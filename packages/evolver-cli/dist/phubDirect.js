import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseEnvFile, resolvePhubActiveEnvPath } from '@evomap/evolver-mcp';
import { canonicalizeHubUrl, readRunningProxyHubSource, restartProxyAndVerify } from './phubProxyRestart.js';
import { askUserPrompt, canPromptUser, NODE_SECRET_RE, probePrivateHub, resolveDirectCredentials } from './phubCredentials.js';
import { acquirePhubLock, restoreFileBackup, safePurgeDir, writeAtomicPair } from './phubStorage.js';
export { askUserPrompt, canPromptUser, NODE_SECRET_RE };
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function hubHashOf(hubUrl) {
    return createHash('sha256').update(canonicalizeHubUrl(hubUrl)).digest('hex').slice(0, 12);
}
function legacyRawHubHashOf(hubUrl) {
    return createHash('sha256').update(hubUrl).digest('hex').slice(0, 12);
}
function resolvePurgeDir(purge, previousHubUrl, activeEnvPath, exists) {
    if (!purge || !previousHubUrl)
        return undefined;
    const phubRoot = join(dirname(activeEnvPath), 'phub');
    const canonicalDir = join(phubRoot, hubHashOf(previousHubUrl));
    if (exists(canonicalDir))
        return canonicalDir;
    const legacyDir = join(phubRoot, legacyRawHubHashOf(previousHubUrl));
    return exists(legacyDir) ? legacyDir : canonicalDir;
}
function renderDirectEnv(p) {
    const noProxy = [...new Set(['127.0.0.1', 'localhost', '::1', p.hubHost])].join(',');
    return [
        '# Managed by `evolver phub init`. Run `evolver phub exit` to return to the default public Hub.',
        'EVOMAP_HUB_MODE=public', `EVOMAP_HUB_URL=${p.hubUrl}`, `EVOMAP_NODE_ID=${p.nodeId}`, `EVOMAP_NODE_SECRET=${p.nodeSecret}`,
        `EVOLVER_PROXY_STORE=${p.storePath}`, `NO_PROXY=${noProxy}`, `no_proxy=${noProxy}`,
        'EVOLVER_ATP_AUTODELIVER=off', 'EVOLVER_ANTI_ABUSE_TELEMETRY=off',
        ...(p.allowInsecure ? ['EVOMAP_HUB_ALLOW_INSECURE=1'] : []), '',
    ].join('\n');
}
function emitError(json, error) {
    if (json)
        process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    else
        process.stderr.write(`${error}\n`);
    return 1;
}
function formatProxyLine(proxy, fallbackHub) {
    if (proxy.action === 'skipped')
        return 'proxy: restart skipped (--no-restart)';
    if (!proxy.ok)
        return `proxy: restart failed (${proxy.error ?? 'unknown error'})`;
    if (fallbackHub)
        return `proxy: restarted on default Hub (${proxy.hubUrl ?? fallbackHub}, pid=${proxy.pid ?? 'unknown'})`;
    return `proxy: restarted (${proxy.action}, pid=${proxy.pid ?? 'unknown'}, url=${proxy.proxyUrl ?? 'unknown'}, auth=${proxy.hubAuthStatus ?? 'pending'})`;
}
function readExistingEnv(path, exists, readFile) {
    if (!exists(path))
        return {};
    try {
        return parseEnvFile(readFile(path));
    }
    catch {
        return {};
    }
}
function resolveTransportSecurity(parsedUrl, opts) {
    const loopback = LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase());
    const allowInsecure = opts.allowInsecure || (parsedUrl.protocol === 'http:' && loopback);
    if (parsedUrl.protocol === 'http:' && !allowInsecure) {
        return { ok: false, error: 'non-loopback http:// PrivateHub requires --allow-insecure (use https:// in production)' };
    }
    if (parsedUrl.protocol === 'http:' && loopback && !opts.allowInsecure && !opts.json) {
        process.stderr.write('[phub] loopback http:// detected; enabling EVOMAP_HUB_ALLOW_INSECURE=1 for local dev\n');
    }
    return { ok: true, allowInsecure };
}
async function maybeRestartProxy(noRestart, deps, target) {
    if (noRestart)
        return { ok: true, action: 'skipped' };
    if (deps.restartProxy) {
        return deps.restartProxy({
            env: target.env,
            ...(target.expectedHubUrl ? { expectedHubUrl: target.expectedHubUrl } : {}),
            ...(target.expectExitPhub ? { expectExitPhub: target.expectExitPhub } : {}),
        });
    }
    return restartProxyAndVerify({
        env: target.env, homeDir: target.homeDir,
        ...(deps.exists ? { exists: deps.exists } : {}), ...(deps.readFile ? { readFile: deps.readFile } : {}),
        ...(deps.fetch ? { fetchFn: deps.fetch } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}),
        ...(target.expectedHubUrl ? { expectedHubUrl: target.expectedHubUrl } : {}),
        ...(target.expectExitPhub ? { expectExitPhub: target.expectExitPhub } : {}),
    });
}
function parseDirectUrl(raw) {
    try {
        const canonical = canonicalizeHubUrl(raw);
        const url = new URL(canonical);
        if (url.protocol !== 'https:' && url.protocol !== 'http:')
            return { ok: false, error: 'hub URL must use http or https' };
        return { ok: true, url, canonical };
    }
    catch {
        return { ok: false, error: 'invalid PrivateHub URL' };
    }
}
function emitInitResult(params) {
    const result = {
        ok: params.proxy.ok, hubUrl: params.hubUrl, nodeId: params.creds.nodeId, credentialSource: params.creds.source,
        ...(params.creds.enrollmentState ? { enrollmentState: params.creds.enrollmentState } : {}),
        activeEnvFile: params.activeEnvPath, hubEnvFile: params.hubEnvPath,
        ...(params.rolledBack ? { activeConfigRolledBack: true } : {}), proxy: params.proxy,
    };
    if (params.json)
        process.stdout.write(`${JSON.stringify(result)}\n`);
    else
        process.stdout.write([
            `${params.proxy.ok ? 'connected' : 'failed to activate'} PrivateHub: ${params.hubUrl}`,
            `node_id: ${params.creds.nodeId} (${params.creds.source})`,
            `active config: ${params.activeEnvPath}${params.rolledBack ? ' (rolled back)' : ''}`,
            formatProxyLine(params.proxy),
            ...(params.proxy.ok ? ['run `evolver phub exit` at any time to return to the default public Hub.'] : []),
        ].join('\n') + '\n');
    return params.proxy.ok ? 0 : 1;
}
export async function runDirectPhubInit(opts, deps) {
    const parsed = parseDirectUrl(opts.hubUrl);
    if (!parsed.ok)
        return emitError(opts.json, parsed.error);
    const transport = resolveTransportSecurity(parsed.url, opts);
    if (!transport.ok)
        return emitError(opts.json, transport.error);
    const env = (deps.env ?? process.env);
    const homeDir = deps.homeDir ?? homedir();
    const activeEnvPath = resolvePhubActiveEnvPath(env, homeDir);
    const fetchFn = deps.fetch ?? globalThis.fetch;
    const probe = await probePrivateHub(fetchFn, parsed.canonical, transport.allowInsecure);
    if (!probe.ok)
        return emitError(opts.json, probe.error);
    const hubDir = join(dirname(activeEnvPath), 'phub', hubHashOf(parsed.canonical));
    const hubEnvPath = join(hubDir, 'phub.env');
    const existing = readExistingEnv(hubEnvPath, deps.exists ?? existsSync, deps.readFile ?? ((p) => readFileSync(p, 'utf8')));
    const resolved = await resolveDirectCredentials({ opts: { ...opts, hubUrl: parsed.canonical, allowInsecure: transport.allowInsecure }, deps, fetchFn, existing });
    if (!resolved.ok)
        return emitError(opts.json, resolved.error);
    const lock = acquirePhubLock(activeEnvPath, deps);
    if (!lock.ok)
        return emitError(opts.json, lock.error);
    try {
        const content = renderDirectEnv({
            hubUrl: parsed.canonical, hubHost: parsed.url.hostname, nodeId: resolved.creds.nodeId,
            nodeSecret: resolved.creds.nodeSecret, storePath: join(hubDir, 'proxy', 'mailbox.db'), allowInsecure: transport.allowInsecure,
        });
        const written = writeAtomicPair([{ path: hubEnvPath, content }, { path: activeEnvPath, content }], deps);
        if (!written.ok)
            return emitError(opts.json, written.error);
        const proxy = await maybeRestartProxy(opts.noRestart, deps, { env, homeDir, expectedHubUrl: parsed.canonical });
        let rolledBack = false;
        if (!proxy.ok && !opts.noRestart) {
            const backup = written.backups.get(resolve(activeEnvPath));
            if (backup)
                rolledBack = restoreFileBackup(activeEnvPath, backup, deps);
        }
        return emitInitResult({ json: opts.json, hubUrl: parsed.canonical, creds: resolved.creds, activeEnvPath, hubEnvPath, rolledBack, proxy });
    }
    finally {
        lock.release();
    }
}
function emitExitResult(json, params) {
    const result = {
        ok: params.proxy.ok, exited: params.proxy.ok,
        ...(params.previousHubUrl ? { previousHubUrl: params.previousHubUrl } : {}),
        ...(params.purgedDir ? { purgedDir: params.purgedDir } : {}),
        ...(params.purgeWarning ? { purgeWarning: params.purgeWarning } : {}),
        ...(params.activeConfigRolledBack ? { activeConfigRolledBack: true } : {}),
        proxy: params.proxy,
    };
    if (json)
        process.stdout.write(`${JSON.stringify(result)}\n`);
    else
        process.stdout.write([
            `${params.proxy.ok ? 'exited' : 'failed to exit'} PrivateHub${params.previousHubUrl ? ` (${params.previousHubUrl})` : ''}`,
            ...(params.purgedDir ? [`purged local hub credentials: ${params.purgedDir}`] : []),
            ...(params.purgeWarning ? [`warning: ${params.purgeWarning}`] : []),
            formatProxyLine(params.proxy, 'https://evomap.ai'),
        ].join('\n') + '\n');
    return params.proxy.ok ? 0 : 1;
}
async function handleMissingActiveExit(opts, deps, ctx) {
    const runningSource = opts.noRestart ? undefined : await readRunningProxyHubSource({
        env: ctx.env, homeDir: ctx.homeDir, exists: ctx.exists, readFile: ctx.readFile, ...(deps.fetch ? { fetchFn: deps.fetch } : {}),
    });
    if (runningSource !== 'phub_active') {
        const res = { ok: true, exited: false, alreadyDefault: true, activeEnvFile: ctx.activeEnvPath };
        process.stdout.write(opts.json ? `${JSON.stringify(res)}\n` : 'PrivateHub is not active (already using the default public Hub).\n');
        return 0;
    }
    const proxy = await maybeRestartProxy(false, deps, { env: ctx.env, homeDir: ctx.homeDir, expectExitPhub: true });
    return emitExitResult(opts.json, { proxy });
}
function resolveExitContext(deps) {
    const env = (deps.env ?? process.env);
    const homeDir = deps.homeDir ?? homedir();
    return {
        env,
        homeDir,
        activeEnvPath: resolvePhubActiveEnvPath(env, homeDir),
        exists: deps.exists ?? existsSync,
        readFile: deps.readFile ?? ((p) => readFileSync(p, 'utf8')),
        removeFile: deps.removeFile ?? ((p) => { rmSync(p, { force: true }); }),
        removeDir: deps.removeDir ?? ((p) => { rmSync(p, { recursive: true, force: true }); }),
    };
}
export async function runDirectPhubExit(opts, deps) {
    const ctx = resolveExitContext(deps);
    const lock = acquirePhubLock(ctx.activeEnvPath, deps);
    if (!lock.ok)
        return emitError(opts.json, lock.error);
    try {
        if (!ctx.exists(ctx.activeEnvPath))
            return handleMissingActiveExit(opts, deps, ctx);
        const previousContent = ctx.readFile(ctx.activeEnvPath);
        const previousHubUrl = readExistingEnv(ctx.activeEnvPath, ctx.exists, ctx.readFile)['EVOMAP_HUB_URL']?.trim() || undefined;
        try {
            ctx.removeFile(ctx.activeEnvPath);
        }
        catch (err) {
            return emitError(opts.json, `failed to remove ${ctx.activeEnvPath}: ${err instanceof Error ? err.message : String(err)}`);
        }
        const proxy = await maybeRestartProxy(opts.noRestart, deps, { env: ctx.env, homeDir: ctx.homeDir, expectExitPhub: true });
        if (!proxy.ok) {
            const rolledBack = restoreFileBackup(ctx.activeEnvPath, { existed: true, content: previousContent }, deps);
            return emitExitResult(opts.json, { ...(previousHubUrl ? { previousHubUrl } : {}), ...(rolledBack ? { activeConfigRolledBack: true } : {}), proxy });
        }
        const targetPurge = resolvePurgeDir(opts.purge, previousHubUrl, ctx.activeEnvPath, ctx.exists);
        return emitExitResult(opts.json, { ...(previousHubUrl ? { previousHubUrl } : {}), ...safePurgeDir(targetPurge, ctx.removeDir), proxy });
    }
    finally {
        lock.release();
    }
}