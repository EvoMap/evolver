import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { assertHubUrlSecure } from '@evomap/evolver-adapter-public';
import { canonicalizeHubUrl, fetchJsonSafe } from './phubProxyRestart.js';
export const NODE_SECRET_RE = /^[a-f0-9]{64}$/i;
const DEFAULT_CAPABILITIES = ['heartbeat', 'recall', 'fetch', 'reuse-result', 'publish', 'mailbox'];
export function readSecretFromStdin(label) {
    try {
        const raw = readFileSync(0, 'utf8').trim();
        return raw ? { ok: true, value: raw } : { ok: false, error: `--${label}-stdin received empty input` };
    }
    catch (err) {
        return { ok: false, error: `failed to read --${label}-stdin: ${err instanceof Error ? err.message : String(err)}` };
    }
}
function pickSecretFlag(flags, key) {
    const val = flags[key];
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}
function readRequestedStdin(inviteStdin, secretStdin) {
    if (!inviteStdin && !secretStdin)
        return { ok: true };
    const kind = inviteStdin ? 'invite' : 'secret';
    const read = readSecretFromStdin(inviteStdin ? 'invite' : 'node-secret');
    return read.ok ? { ok: true, kind, value: read.value } : read;
}
export function resolveDirectSecretFlags(flags, env, json) {
    const inviteStdin = flags['invite-stdin'] === true;
    const secretStdin = flags['node-secret-stdin'] === true;
    if (inviteStdin && secretStdin)
        return { ok: false, error: '--invite-stdin and --node-secret-stdin cannot both be set' };
    const stdin = readRequestedStdin(inviteStdin, secretStdin);
    if (!stdin.ok)
        return stdin;
    const rawInvite = pickSecretFlag(flags, 'invite');
    const rawSecret = pickSecretFlag(flags, 'node-secret');
    if (!json && (rawInvite || rawSecret)) {
        process.stderr.write('[phub] tip: prefer --invite-stdin / --node-secret-stdin or interactive prompt to avoid recording secrets in shell history\n');
    }
    const invite = stdin.kind === 'invite' ? stdin.value : (rawInvite ?? env['EVOMAP_PHUB_INVITE']?.trim() ?? undefined);
    const nodeSecret = stdin.kind === 'secret' ? stdin.value : rawSecret;
    return { ok: true, ...(invite ? { invite } : {}), ...(nodeSecret ? { nodeSecret } : {}) };
}
export function canPromptUser(deps) {
    return Boolean(deps.prompt) || Boolean(process.stdin.isTTY && process.stdout.isTTY);
}
export async function askUserPrompt(deps, question) {
    if (deps.prompt)
        return deps.prompt(question);
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        return await rl.question(question);
    }
    finally {
        rl.close();
    }
}
export async function askSecretPrompt(deps, question) {
    if (deps.prompt)
        return deps.prompt(question);
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
        return askUserPrompt(deps, question);
    }
    return new Promise((resolve) => {
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        let buf = '';
        process.stderr.write(question);
        stdin.setRawMode(true);
        stdin.resume();
        const finish = (value) => {
            stdin.off('data', onData);
            stdin.setRawMode(Boolean(wasRaw));
            stdin.pause();
            process.stderr.write('\n');
            resolve(value);
        };
        const onData = (chunk) => {
            for (const ch of chunk.toString('utf8')) {
                if (ch === '\r' || ch === '\n' || ch === '\u0004') {
                    finish(buf);
                    return;
                }
                if (ch === '\u0003') {
                    finish('');
                    return;
                }
                if (ch === '\u007f' || ch === '\b')
                    buf = buf.slice(0, -1);
                else if (ch >= ' ')
                    buf += ch;
            }
        };
        stdin.on('data', onData);
    });
}
function hubSchemeEnv(allowInsecure) {
    return allowInsecure ? { EVOMAP_HUB_ALLOW_INSECURE: '1' } : {};
}
function stripControlChars(value) {
    let out = '';
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        out += code < 0x20 || code === 0x7f ? ' ' : value[i];
    }
    return out.trim();
}
function responseReason(status, body) {
    const code = typeof body['code'] === 'string' ? body['code'] : typeof body['error'] === 'string' ? body['error'] : `http_${status}`;
    const rawMsg = typeof body['message'] === 'string' ? stripControlChars(body['message']) : '';
    return rawMsg ? `${code}: ${rawMsg}` : code;
}
export async function probePrivateHub(fetchFn, hubUrl, allowInsecure = false) {
    const readyUrl = `${hubUrl}/health/ready`;
    assertHubUrlSecure(readyUrl, hubSchemeEnv(allowInsecure));
    const ready = await fetchJsonSafe(fetchFn, readyUrl, { method: 'GET' });
    if (!ready.ok)
        return { ok: false, error: `PrivateHub unreachable at ${readyUrl}: ${ready.error}` };
    if (ready.status < 200 || ready.status >= 300)
        return { ok: false, error: `PrivateHub /health/ready returned HTTP ${ready.status}` };
    // Best-effort capability preflight (older or minimal PrivateHub builds may not expose this route).
    void await fetchJsonSafe(fetchFn, `${hubUrl}/a2a/capabilities`, { method: 'GET' }, 5_000);
    return { ok: true };
}
async function verifyNodeSecret(fetchFn, hubUrl, nodeSecret, allowInsecure) {
    const statusUrl = `${hubUrl}/a2a/mailbox/status`;
    assertHubUrlSecure(statusUrl, hubSchemeEnv(allowInsecure));
    const res = await fetchJsonSafe(fetchFn, statusUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${nodeSecret}` },
    });
    if (!res.ok)
        return { ok: false, rejected: false, reason: res.error };
    if (res.status >= 200 && res.status < 300)
        return { ok: true };
    return { ok: false, rejected: res.status === 401 || res.status === 403, reason: responseReason(res.status, res.body) };
}
function parseHelloPayload(body, fallbackNodeId) {
    const raw = body['payload'];
    const payload = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : body;
    const secret = typeof payload['node_secret'] === 'string' ? payload['node_secret'].trim() : '';
    if (!NODE_SECRET_RE.test(secret))
        return { ok: false, reason: 'hello succeeded without returning a 64-hex node_secret' };
    const assigned = typeof payload['your_node_id'] === 'string' && payload['your_node_id'].trim() ? payload['your_node_id'].trim() : fallbackNodeId;
    const enrollmentState = typeof payload['enrollment_state'] === 'string' ? payload['enrollment_state'] : undefined;
    return { ok: true, nodeId: assigned, nodeSecret: secret, ...(enrollmentState ? { enrollmentState } : {}) };
}
async function exchangeHello(fetchFn, hubUrl, nodeId, allowInsecure, invitationToken) {
    const helloUrl = `${hubUrl}/private/a2a/hello`;
    assertHubUrlSecure(helloUrl, hubSchemeEnv(allowInsecure));
    const envelope = {
        protocol: 'gep-a2a',
        protocol_version: '1.0.0',
        message_type: 'hello',
        message_id: `msg-hello-${nodeId}-${randomBytes(4).toString('hex')}`,
        sender_id: nodeId,
        timestamp: new Date().toISOString(),
        payload: {
            display_name: nodeId,
            provider: 'evolver',
            version: 'evolver-v2',
            capabilities: [...DEFAULT_CAPABILITIES],
            ...(invitationToken ? { invitation_token: invitationToken } : {}),
        },
    };
    const res = await fetchJsonSafe(fetchFn, helloUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envelope),
    });
    if (!res.ok)
        return { ok: false, reason: res.error };
    if (res.status < 200 || res.status >= 300)
        return { ok: false, reason: responseReason(res.status, res.body) };
    return parseHelloPayload(res.body, nodeId);
}
async function resolveInteractiveCredential(params) {
    const pasted = (await askSecretPrompt(params.deps, 'Invitation token (evoinv_...) or existing 64-hex node_secret: ')).trim();
    if (!pasted)
        return { ok: false, error: 'aborted: no invitation token or node_secret provided' };
    let nodeId = params.defaultNodeId;
    if (NODE_SECRET_RE.test(pasted)) {
        if (!params.hasExplicitNodeId) {
            const prompted = (await askUserPrompt(params.deps, `Node ID [${nodeId}]: `)).trim();
            if (prompted)
                nodeId = prompted;
        }
        const check = await verifyNodeSecret(params.fetchFn, params.hubUrl, pasted, params.allowInsecure);
        if (!check.ok)
            return { ok: false, error: `PrivateHub rejected node_secret (${check.reason})` };
        return { ok: true, creds: { nodeId, nodeSecret: pasted, source: 'flag_secret' } };
    }
    const exchanged = await exchangeHello(params.fetchFn, params.hubUrl, nodeId, params.allowInsecure, pasted);
    if (!exchanged.ok)
        return { ok: false, error: `PrivateHub invitation exchange failed (${exchanged.reason})` };
    return {
        ok: true,
        creds: {
            nodeId: exchanged.nodeId, nodeSecret: exchanged.nodeSecret, source: 'invite_redeem',
            ...(exchanged.enrollmentState ? { enrollmentState: exchanged.enrollmentState } : {}),
        },
    };
}
function sameHubUrl(a, b) {
    if (!a)
        return false;
    try {
        return canonicalizeHubUrl(a) === canonicalizeHubUrl(b);
    }
    catch {
        return a === b;
    }
}
async function tryReuseSavedCredentials(fetchFn, opts, existing, fallbackId) {
    const savedSecret = existing['EVOMAP_NODE_SECRET']?.trim();
    if (opts.force || !sameHubUrl(existing['EVOMAP_HUB_URL']?.trim(), opts.hubUrl) || !savedSecret || !NODE_SECRET_RE.test(savedSecret)) {
        return { status: 'skip' };
    }
    const check = await verifyNodeSecret(fetchFn, opts.hubUrl, savedSecret, opts.allowInsecure);
    if (check.ok)
        return { status: 'reused', creds: { nodeId: fallbackId, nodeSecret: savedSecret, source: 'reused' } };
    if (!check.rejected) {
        return { status: 'transient_error', error: `could not verify saved PrivateHub credentials (${check.reason}); retry or pass --force to re-enroll` };
    }
    return { status: 'skip' };
}
export async function resolveDirectCredentials(params) {
    const { opts, deps, fetchFn, existing } = params;
    const fallbackId = opts.nodeId ?? existing['EVOMAP_NODE_ID']?.trim() ?? `node_${randomBytes(8).toString('hex')}`;
    if (opts.nodeSecret) {
        const check = await verifyNodeSecret(fetchFn, opts.hubUrl, opts.nodeSecret, opts.allowInsecure);
        return check.ok
            ? { ok: true, creds: { nodeId: fallbackId, nodeSecret: opts.nodeSecret, source: 'flag_secret' } }
            : { ok: false, error: `PrivateHub rejected --node-secret (${check.reason})` };
    }
    if (opts.invite) {
        const ex = await exchangeHello(fetchFn, opts.hubUrl, fallbackId, opts.allowInsecure, opts.invite);
        return ex.ok
            ? { ok: true, creds: { nodeId: ex.nodeId, nodeSecret: ex.nodeSecret, source: 'invite_redeem', ...(ex.enrollmentState ? { enrollmentState: ex.enrollmentState } : {}) } }
            : { ok: false, error: `PrivateHub invitation exchange failed (${ex.reason})` };
    }
    const reused = await tryReuseSavedCredentials(fetchFn, opts, existing, fallbackId);
    if (reused.status === 'reused')
        return { ok: true, creds: reused.creds };
    if (reused.status === 'transient_error')
        return { ok: false, error: reused.error };
    const open = await exchangeHello(fetchFn, opts.hubUrl, fallbackId, opts.allowInsecure);
    if (open.ok) {
        return { ok: true, creds: { nodeId: open.nodeId, nodeSecret: open.nodeSecret, source: 'open_enroll', ...(open.enrollmentState ? { enrollmentState: open.enrollmentState } : {}) } };
    }
    if (canPromptUser(deps)) {
        return resolveInteractiveCredential({
            deps, fetchFn, hubUrl: opts.hubUrl, allowInsecure: opts.allowInsecure,
            defaultNodeId: fallbackId, hasExplicitNodeId: Boolean(opts.nodeId || existing['EVOMAP_NODE_ID']),
        });
    }
    return { ok: false, error: `PrivateHub requires enrollment credentials (${open.reason}); re-run with --invite-stdin, --invite <evoinv_...>, or --node-secret-stdin` };
}