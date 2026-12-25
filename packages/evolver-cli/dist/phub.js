import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { expandHomePath } from '@evomap/evolver-mcp';
import { runDoctor } from './doctor.js';
import { canonicalizeHubUrl } from './phubProxyRestart.js';
import { resolveDirectSecretFlags } from './phubCredentials.js';
import { askUserPrompt, canPromptUser, NODE_SECRET_RE, runDirectPhubExit, runDirectPhubInit, } from './phubDirect.js';
const USAGE = [
    'usage: evolver phub init <hub_url> [--invite-stdin | --invite <token>] [--node-id <id>] [--node-secret-stdin | --node-secret <hex>] [--allow-insecure] [--no-restart] [--force] [--json]',
    '       evolver phub exit [--purge] [--no-restart] [--json]',
    '       evolver phub <doctor|status> [--root <dir>] [--json] [--env-catalog]',
    '       evolver phub init --env-file <path> [--hub <url>] [--subject <id>] [--adapter-module <module>] [--profile-descriptor <json>] [--force] [--json]',
    '',
].join('\n');
const BOOL_FLAGS = new Set(['force', 'json', 'help', 'h', 'allow-insecure', 'no-restart', 'purge', 'invite-stdin', 'node-secret-stdin']);
function parseArgs(argv) {
    const flags = {};
    const positionals = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a)
            continue;
        if (a === '-h') {
            flags['h'] = true;
            continue;
        }
        if (!a.startsWith('--')) {
            positionals.push(a);
            continue;
        }
        const key = a.slice(2);
        const eq = key.indexOf('=');
        if (eq >= 0)
            flags[key.slice(0, eq)] = key.slice(eq + 1);
        else if (!BOOL_FLAGS.has(key) && argv[i + 1] && !argv[i + 1].startsWith('--'))
            flags[key] = argv[++i];
        else
            flags[key] = true;
    }
    return { flags, positionals };
}
function stringFlag(flags, name) {
    const value = flags[name];
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
function missingFlagValue(flags, name) {
    return flags[name] === true || (typeof flags[name] === 'string' && flags[name].trim().length === 0);
}
function resolveInitPath(raw, cwd) {
    const expanded = raw.startsWith('~') ? expandHomePath(raw) : raw;
    return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}
function rejectControlValue(label, value) {
    return /[\0\r\n]/.test(value) ? `--${label} must be a single-line value` : undefined;
}
function validateHubUrl(value) {
    const control = rejectControlValue('hub', value);
    if (control)
        return { ok: false, error: control };
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && url.protocol !== 'http:')
            return { ok: false, error: '--hub must use http or https' };
        return { ok: true, url: canonicalizeHubUrl(value) };
    }
    catch {
        return { ok: false, error: '--hub must be a valid URL' };
    }
}
function checkSingleLineFields(pairs) {
    for (const [label, value] of pairs) {
        if (!value)
            continue;
        const err = rejectControlValue(label, value);
        if (err)
            return err;
    }
    return undefined;
}
function parseLegacyInitOptions(flags, cwd) {
    const json = flags['json'] === true;
    if (missingFlagValue(flags, 'env-file'))
        return { ok: false, error: 'missing value for --env-file', json };
    if (missingFlagValue(flags, 'profile-descriptor'))
        return { ok: false, error: 'missing value for --profile-descriptor', json };
    const envFileRaw = stringFlag(flags, 'env-file');
    if (!envFileRaw)
        return { ok: false, error: 'phub init requires --env-file <path>', json };
    const hubUrl = stringFlag(flags, 'hub') ?? 'https://private-hub-test.example.com';
    const adapterModule = stringFlag(flags, 'adapter-module') ?? '@evomap/evolver-adapter-private';
    const subject = stringFlag(flags, 'subject');
    const profileRaw = stringFlag(flags, 'profile-descriptor');
    const controlErr = checkSingleLineFields([['env-file', envFileRaw], ['adapter-module', adapterModule], ['subject', subject], ['profile-descriptor', profileRaw]]);
    if (controlErr)
        return { ok: false, error: controlErr, json };
    const hub = validateHubUrl(hubUrl);
    if (!hub.ok)
        return { ok: false, error: hub.error, json };
    return {
        ok: true,
        opts: {
            envFile: resolveInitPath(envFileRaw, cwd), hubUrl: hub.url, adapterModule,
            ...(subject ? { subject } : {}), ...(profileRaw ? { profileDescriptor: resolveInitPath(profileRaw, cwd) } : {}),
            force: flags['force'] === true, json,
        },
    };
}
async function parseDirectInitOptions(flags, positionals, deps) {
    const json = flags['json'] === true;
    const missing = ['hub', 'invite', 'node-id', 'node-secret'].find((name) => missingFlagValue(flags, name));
    if (missing)
        return { ok: false, error: `missing value for --${missing}`, json };
    let hubRaw = positionals[0]?.trim() || stringFlag(flags, 'hub');
    if (!hubRaw && canPromptUser(deps)) {
        hubRaw = (await askUserPrompt(deps, 'PrivateHub URL (e.g. https://privatehub.company.com): ')).trim();
    }
    if (!hubRaw)
        return { ok: false, error: 'phub init requires <hub_url> (or --env-file <path>)', json };
    const hub = validateHubUrl(hubRaw);
    if (!hub.ok)
        return { ok: false, error: hub.error, json };
    const secrets = resolveDirectSecretFlags(flags, deps.env ?? process.env, json);
    if (!secrets.ok)
        return { ok: false, error: secrets.error, json };
    const nodeId = stringFlag(flags, 'node-id');
    const controlErr = checkSingleLineFields([['invite', secrets.invite], ['node-id', nodeId], ['node-secret', secrets.nodeSecret]]);
    if (controlErr)
        return { ok: false, error: controlErr, json };
    if (secrets.nodeSecret && !NODE_SECRET_RE.test(secrets.nodeSecret))
        return { ok: false, error: '--node-secret must be a 64-character hex string', json };
    return {
        ok: true,
        opts: {
            hubUrl: hub.url, ...(secrets.invite ? { invite: secrets.invite } : {}), ...(nodeId ? { nodeId } : {}),
            ...(secrets.nodeSecret ? { nodeSecret: secrets.nodeSecret } : {}),
            allowInsecure: flags['allow-insecure'] === true, noRestart: flags['no-restart'] === true, force: flags['force'] === true, json,
        },
    };
}
function renderLegacyEnvFile(opts) {
    return [
        '# PHub private runtime env file.',
        '# Keep real credentials here only; runtime configs should reference this file through EVOLVER_ENV_FILE.',
        'EVOMAP_HUB_MODE=private',
        `EVOMAP_HUB_URL=${opts.hubUrl}`,
        '# Fill exactly one enterprise token alias before running live smoke or evolver-proxy.',
        '# EVOMAP_ENTERPRISE_TOKEN=replace-with-enterprise-token',
        '# EVOMAP_PRIVATE_HUB_TOKEN=replace-with-enterprise-token',
        opts.subject ? `EVOMAP_ENTERPRISE_SUBJECT=${opts.subject}` : '# EVOMAP_ENTERPRISE_SUBJECT=alice@example.com',
        `EVOMAP_PRIVATE_ADAPTER_MODULE=${opts.adapterModule}`,
        '',
        '# Local loopback proxy settings. Replace the IPC token with a long random value before real use.',
        '# EVOLVER_IPC_TOKEN=replace-with-long-random-ipc-token',
        'EVOLVER_PROXY_URL=http://127.0.0.1:19820',
        'EVOLVER_REUSE_BEFORE_SOLVE=1',
        'NO_PROXY=127.0.0.1,localhost,::1',
        '',
    ].join('\n');
}
function renderProfileDescriptor(opts) {
    return `${JSON.stringify({
        envFile: opts.envFile,
        manualHints: {
            'http-agent': [
                'Use the PHub HTTP/A2A endpoint supplied by the enterprise adapter.',
                'Keep Authorization material in EVOLVER_ENV_FILE; do not inline bearer tokens in runtime config.',
            ],
            openclaw: ['Register the OpenClaw MCP bridge with the evolver MCP stdio server.'],
        },
    }, null, 2)}\n`;
}
function initTargetKey(path) {
    const key = resolve(path);
    return process.platform === 'win32' ? key.toLowerCase() : key;
}
function reportLegacyError(json, error) {
    if (json)
        process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    else
        process.stderr.write(`${error}\n`);
    return 1;
}
function rollbackLegacyWrites(paths, backups, writeFile, removeFile) {
    for (const p of [...paths].reverse()) {
        const b = backups.get(initTargetKey(p));
        try {
            if (b?.existed)
                writeFile(p, b.content ?? '', { encoding: 'utf8', mode: 0o600, flag: 'w' });
            else
                removeFile(p);
        }
        catch { /* best-effort rollback */ }
    }
}
function writeLegacyTargets(writes, force, deps) {
    const exists = deps.exists ?? existsSync;
    const reader = deps.readFile ?? ((p) => readFileSync(p, 'utf8'));
    const writeFile = deps.writeFile ?? ((p, c, o) => writeFileSync(p, c, o));
    const mkdir = deps.mkdir ?? ((p, o) => { mkdirSync(p, o); });
    const removeFile = deps.removeFile ?? ((p) => { rmSync(p, { force: true }); });
    const backups = new Map();
    for (const w of writes) {
        if (!exists(w.path)) {
            backups.set(initTargetKey(w.path), { path: w.path, existed: false });
            continue;
        }
        try {
            backups.set(initTargetKey(w.path), { path: w.path, existed: true, content: reader(w.path) });
        }
        catch (err) {
            return { ok: false, error: `phub init failed to read existing file before overwrite: ${err instanceof Error ? err.message : String(err)}` };
        }
    }
    const created = [];
    let active;
    try {
        for (const w of writes) {
            active = w.path;
            mkdir(dirname(w.path), { recursive: true });
            writeFile(w.path, w.content, { encoding: 'utf8', mode: 0o600, flag: force ? 'w' : 'wx' });
            created.push(w.path);
            active = undefined;
        }
        return { ok: true, created };
    }
    catch (err) {
        rollbackLegacyWrites([...created, ...(active ? [active] : [])], backups, writeFile, removeFile);
        return { ok: false, error: `phub init failed to write file: ${err instanceof Error ? err.message : String(err)}` };
    }
}
function runLegacyPhubInit(opts, deps) {
    if (opts.profileDescriptor && initTargetKey(opts.profileDescriptor) === initTargetKey(opts.envFile)) {
        return reportLegacyError(opts.json, 'phub init requires --env-file and --profile-descriptor to point to different files');
    }
    const exists = deps.exists ?? existsSync;
    const targets = [opts.envFile, ...(opts.profileDescriptor ? [opts.profileDescriptor] : [])];
    const existing = targets.filter((p) => exists(p));
    if (existing.length > 0 && !opts.force) {
        return reportLegacyError(opts.json, `phub init refused to overwrite existing file(s): ${existing.join(', ')} (use --force to overwrite)`);
    }
    const writes = [
        ...(opts.profileDescriptor ? [{ path: opts.profileDescriptor, content: renderProfileDescriptor(opts) }] : []),
        { path: opts.envFile, content: renderLegacyEnvFile(opts) },
    ];
    const written = writeLegacyTargets(writes, opts.force, deps);
    if (!written.ok)
        return reportLegacyError(opts.json, written.error);
    const next = [
        `edit ${opts.envFile} and set exactly one enterprise token alias`,
        `run evolver phub doctor --root <runtime-config-root> with EVOLVER_ENV_FILE=${opts.envFile}`,
        opts.profileDescriptor
            ? `run evolver setup-hooks --runtime=codex --profile-descriptor=${opts.profileDescriptor}`
            : `run evolver setup-hooks --runtime=codex --env-file=${opts.envFile}`,
        `start evolver-proxy with EVOLVER_ENV_FILE=${opts.envFile}`,
    ];
    const result = { envFile: opts.envFile, ...(opts.profileDescriptor ? { profileDescriptor: opts.profileDescriptor } : {}), created: written.created, next };
    if (opts.json)
        process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
    else
        process.stdout.write([`created PHub env file: ${opts.envFile}`, ...(opts.profileDescriptor ? [`created PHub profile descriptor: ${opts.profileDescriptor}`] : []), '', 'next:', ...next.map((l, i) => `  ${i + 1}. ${l}`), ''].join('\n'));
    return 0;
}
async function runPhubInit(argv, deps = {}) {
    const { flags, positionals } = parseArgs(argv);
    if (flags['help'] === true || flags['h'] === true) {
        process.stdout.write(USAGE);
        return 0;
    }
    if (Object.prototype.hasOwnProperty.call(flags, 'env-file')) {
        const parsed = parseLegacyInitOptions(flags, deps.cwd ?? process.cwd());
        if (!parsed.ok) {
            if (parsed.json)
                process.stdout.write(`${JSON.stringify({ ok: false, error: parsed.error })}\n`);
            else
                process.stderr.write(`${parsed.error}\n${USAGE}`);
            return 1;
        }
        return runLegacyPhubInit(parsed.opts, deps);
    }
    const parsed = await parseDirectInitOptions(flags, positionals, deps);
    if (!parsed.ok) {
        if (parsed.json)
            process.stdout.write(`${JSON.stringify({ ok: false, error: parsed.error })}\n`);
        else
            process.stderr.write(`${parsed.error}\n${USAGE}`);
        return 1;
    }
    return runDirectPhubInit(parsed.opts, deps);
}
export async function runPhubCommand(argv, deps = {}) {
    const sub = argv[0];
    if (sub === 'init')
        return runPhubInit(argv.slice(1), deps);
    if (sub === 'exit') {
        const { flags } = parseArgs(argv.slice(1));
        if (flags['help'] === true || flags['h'] === true) {
            process.stdout.write(USAGE);
            return 0;
        }
        return runDirectPhubExit({ purge: flags['purge'] === true, noRestart: flags['no-restart'] === true, json: flags['json'] === true }, deps);
    }
    if (sub === 'doctor' || sub === 'status') {
        return runDoctor(['--private-runtime', ...argv.slice(1)], { ...deps, label: `evolver phub ${sub}` });
    }
    if (sub === undefined || sub === '--help' || sub === '-h') {
        process.stdout.write(USAGE);
        return 0;
    }
    process.stderr.write(USAGE);
    return 1;
}