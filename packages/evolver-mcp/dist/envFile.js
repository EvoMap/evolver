import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
const ENV_FILE_KEY = 'EVOLVER_ENV_FILE';
export const PHUB_ACTIVE_ENV_FILENAME = 'phub-active.env';
const EXPLICIT_HUB_OVERRIDE_KEYS = ['EVOMAP_HUB_URL', 'A2A_HUB_URL', 'EVOMAP_HUB_MODE'];
const PHUB_ACTIVE_ALLOWED_KEY_RE = /^(?:EVOMAP_|EVOLVER_|A2A_|NO_PROXY$|no_proxy$)/;
export function resolvePhubActiveEnvPath(env = process.env, homeDir = homedir()) {
    const rawBase = env['EVOMAP_HOME']?.trim()
        || env['EVOMAP_DIR']?.trim()
        || env['EVOLVER_HOME']?.trim()
        || join(env['HOME']?.trim() || homeDir, '.evomap');
    const base = expandHomePath(rawBase);
    return join(base, PHUB_ACTIVE_ENV_FILENAME);
}
function hasExplicitHubOverride(env) {
    return EXPLICIT_HUB_OVERRIDE_KEYS.some((key) => Boolean(env[key]?.trim()));
}
export function expandHomePath(path) {
    if (path === '~')
        return homedir();
    if (path.startsWith('~/'))
        return join(homedir(), path.slice(2));
    return path;
}
export function parseEnvFile(raw) {
    const out = {};
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#'))
            continue;
        const body = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trimStart() : trimmed;
        const eq = body.indexOf('=');
        if (eq <= 0)
            continue;
        const key = body.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
            continue;
        out[key] = unquoteEnvValue(body.slice(eq + 1).trim());
    }
    return out;
}
function applyParsedEnv(parsed, env, options) {
    const applied = [];
    for (const key of Object.keys(parsed)) {
        if (key === ENV_FILE_KEY)
            continue;
        if (options.allowedKeyPattern && !options.allowedKeyPattern.test(key))
            continue;
        if (options.preserveExisting && env[key]?.trim())
            continue;
        env[key] = parsed[key];
        applied.push(key);
    }
    return applied;
}
export function loadEnvFile(path, env = process.env, options = {}) {
    const resolved = isAbsolute(path) ? path : expandHomePath(path);
    try {
        const parsed = parseEnvFile(readFileSync(resolved, 'utf8'));
        const appliedKeys = applyParsedEnv(parsed, env, options);
        return {
            loaded: true,
            path: resolved,
            keys: options.preserveExisting || options.allowedKeyPattern ? appliedKeys : Object.keys(parsed),
            ...(options.source ? { source: options.source } : {}),
        };
    }
    catch (err) {
        return {
            loaded: false,
            path: resolved,
            keys: [],
            ...(options.source ? { source: options.source } : {}),
            error: err instanceof Error ? err.message : String(err),
        };
    }
}
function isSafeRegularEnvFile(path) {
    try {
        const st = lstatSync(path);
        return st.isFile() && !st.isSymbolicLink();
    }
    catch {
        return false;
    }
}
export function loadEnvFileFromEnv(env = process.env) {
    const path = env[ENV_FILE_KEY]?.trim();
    if (path)
        return loadEnvFile(path, env, { source: 'env_file' });
    if (hasExplicitHubOverride(env))
        return { loaded: false, keys: [] };
    const activePath = resolvePhubActiveEnvPath(env);
    if (!existsSync(activePath) || !isSafeRegularEnvFile(activePath))
        return { loaded: false, keys: [] };
    return loadEnvFile(activePath, env, {
        preserveExisting: true,
        source: 'phub_active',
        allowedKeyPattern: PHUB_ACTIVE_ALLOWED_KEY_RE,
    });
}
export function loadEnvFileFromEnvOrThrow(env = process.env) {
    const result = loadEnvFileFromEnv(env);
    if (result.error)
        throw new Error('failed to load EVOLVER_ENV_FILE');
    return result;
}
function unquoteEnvValue(value) {
    if (value.length >= 2) {
        const first = value[0];
        const last = value[value.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            const inner = value.slice(1, -1);
            return first === '"' ? inner.replace(/\\(["\\nrt])/g, (_, ch) => {
                switch (ch) {
                    case 'n': return '\n';
                    case 'r': return '\r';
                    case 't': return '\t';
                    default: return ch;
                }
            }) : inner;
        }
    }
    return value;
}