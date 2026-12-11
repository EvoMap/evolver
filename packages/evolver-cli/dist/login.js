import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PublicOAuthProvider, connectPublicHub, createOAuthHttpTransport, resolveHubUrl, } from '@evomap/evolver-adapter-public';
import { loadEnvFileFromEnv } from '@evomap/evolver-mcp';
import { resolveIdentityHome } from './identityHome.js';
import { readLegacyNodeId } from './publicHubCredentials.js';
import { getCliVersion } from './version.js';
const LOGIN_USAGE = 'usage: evolver login\n';
function publicAuthDir(opts = {}) {
    const env = opts.env ?? process.env;
    return resolveIdentityHome(env, opts.homeDir);
}
export function publicOAuthTokenPath(opts = {}) {
    return join(publicAuthDir(opts), 'token.json');
}
async function ensurePostLoginNodeId(opts) {
    if (existsSync(join(opts.dir, 'node_secret'))
        || readLegacyNodeId(opts.dir)
        || opts.env['EVOMAP_NODE_ID']?.trim()
        || opts.env['A2A_NODE_ID']?.trim()) {
        return;
    }
    try {
        const { hub } = opts.connectHub({ hubUrl: opts.hubUrl, authMode: 'oauth', evomapDir: opts.dir, senderId: () => undefined });
        const hello = await hub.hello({ rotate: false, evolverVersion: getCliVersion(), preserveCredentials: true });
        if (hello.ok && hello.nodeId) {
            mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
            writeFileSync(join(opts.dir, 'node_id'), hello.nodeId, { encoding: 'utf8', mode: 0o600 });
        }
    }
    catch {
        // Best effort only: login must succeed even if node_id registration/discovery fails offline.
    }
}
function warnIfLegacySecretConfigured(dir, env, stderr) {
    const sources = [];
    if (existsSync(join(dir, 'node_secret')))
        sources.push(join(dir, 'node_secret'));
    if (env['EVOMAP_NODE_SECRET']?.trim())
        sources.push('EVOMAP_NODE_SECRET');
    if (env['A2A_NODE_SECRET']?.trim())
        sources.push('A2A_NODE_SECRET');
    if (sources.length === 0)
        return;
    stderr.write(`warning: legacy node_secret credentials are present (${sources.join(', ')}); `
        + `explicit env node_secret overrides OAuth and legacy node_secret files take precedence on recipe/reuse/skill commands unless reset or unset.\n`);
}
/**
 * `evolver login` — RFC 8628 device authorization grant against the public hub
 * (like `gh auth login`): print a user code + verification URL, then poll until
 * the user approves in the browser, storing the token at ~/.evomap/token.json.
 *
 * Hub URL follows A2A_HUB_URL -> EVOMAP_HUB_URL -> EVOLVER_DEFAULT_HUB_URL -> https://evomap.ai. Credential
 * home follows the same public Hub precedence as publish/ATP:
 * EVOMAP_HOME → EVOMAP_DIR → EVOLVER_HOME → ~/.evomap. The token replaces
 * node_secret for publish + /a2a calls (it carries the `a2a` scope).
 */
export async function runLogin(argv, opts = {}) {
    const stdout = opts.stdout ?? process.stdout;
    const stderr = opts.stderr ?? process.stderr;
    if (argv[0] === '--help' || argv[0] === '-h') {
        stdout.write(LOGIN_USAGE);
        return 0;
    }
    if (argv.length > 0) {
        stderr.write(LOGIN_USAGE);
        return 1;
    }
    const env = { ...(opts.env ?? process.env) };
    loadEnvFileFromEnv(env);
    const hubUrl = resolveHubUrl(env);
    const authOpts = {
        env,
        ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    };
    const dir = publicAuthDir(authOpts);
    const credPath = publicOAuthTokenPath(authOpts);
    const provider = new PublicOAuthProvider({
        credPath,
        machine: { softIdPath: join(dir, 'machine-id') },
        transport: opts.transport ?? createOAuthHttpTransport({ hubUrl }),
        onUserCode: (d) => {
            stdout.write(`\nTo authorize this device:\n` +
                `  1. open  ${d.verificationUri}\n` +
                `  2. enter code:  ${d.userCode}\n\n` +
                `Waiting for approval (Ctrl-C to cancel)...\n`);
        },
    });
    try {
        const cred = await provider.login();
        const exp = cred.expiresAt ? new Date(cred.expiresAt).toISOString() : 'n/a';
        stdout.write(`\n✓ Logged in to ${hubUrl}. Token stored at ${credPath} (expires ${exp}).\n`);
        await ensurePostLoginNodeId({ dir, env, hubUrl, connectHub: opts.connectHub ?? connectPublicHub });
        warnIfLegacySecretConfigured(dir, env, stderr);
        return 0;
    }
    catch (e) {
        stderr.write(`login failed: ${e instanceof Error ? e.message : String(e)}\n`);
        return 1;
    }
}
export function logoutPublicOAuth(opts = {}) {
    const tokenPath = publicOAuthTokenPath(opts);
    const exists = opts.exists ?? existsSync;
    if (!exists(tokenPath))
        return { tokenPath, removed: false };
    (opts.unlink ?? unlinkSync)(tokenPath);
    return { tokenPath, removed: true };
}
export async function runLogout(argv, opts = {}) {
    if (argv[0] === '--help' || argv[0] === '-h') {
        process.stdout.write('用法: evolver logout\n');
        return 0;
    }
    if (argv.length > 0) {
        process.stderr.write('用法: evolver logout\n');
        return 1;
    }
    try {
        const result = logoutPublicOAuth(opts);
        if (result.removed)
            process.stdout.write(`Logged out. Removed OAuth token at ${result.tokenPath}\n`);
        else
            process.stdout.write(`Already logged out. No OAuth token at ${result.tokenPath}\n`);
        return 0;
    }
    catch (err) {
        process.stderr.write(`logout failed: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
    }
}