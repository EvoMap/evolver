import { Readable } from 'node:stream';
import { EnvHttpProxyAgent, request } from 'undici';
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const MAX_RELEASE_REDIRECTS = 5;
function envValue(env, upper) {
    return env[upper]?.trim() || env[upper.toLowerCase()]?.trim() || undefined;
}
function hasProxyEnv(env) {
    return PROXY_ENV_KEYS.some((key) => Boolean(env[key]?.trim()));
}
// Destroying an unread undici body without an 'error' listener crashes the process (see hubFetch).
function discardBody(body) {
    body.on('error', () => { }).destroy();
}
function headersOf(raw) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(raw)) {
        for (const item of [value ?? []].flat())
            headers.append(name, item);
    }
    return headers;
}
function responseOf({ statusCode, headers, body }) {
    if (NULL_BODY_STATUSES.has(statusCode))
        discardBody(body);
    const stream = NULL_BODY_STATUSES.has(statusCode) ? null : Readable.toWeb(body);
    return new Response(stream, { status: statusCode, headers: headersOf(headers) });
}
async function requestFollowingRedirects(url, dispatcher, signal) {
    let current = url;
    for (let hops = 0;; hops += 1) {
        const reply = await request(current, { dispatcher, signal: signal ?? undefined });
        const location = reply.headers['location'];
        if (!REDIRECT_STATUSES.has(reply.statusCode) || typeof location !== 'string')
            return responseOf(reply);
        discardBody(reply.body);
        current = new URL(location, current);
        if (hops >= MAX_RELEASE_REDIRECTS || current.protocol !== 'https:') {
            throw new Error(`release_redirect_rejected:${current.origin}`);
        }
    }
}
const proxyAgents = new Map();
// One agent per proxy config for the life of the process, so repeated update checks reuse its idle sockets instead of leaking agents.
function proxyAgentFor(config) {
    const key = JSON.stringify([config.httpProxy, config.httpsProxy, config.noProxy]);
    let agent = proxyAgents.get(key);
    if (!agent)
        proxyAgents.set(key, agent = new EnvHttpProxyAgent(config));
    return agent;
}
/**
 * Node's built-in fetch ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY=1, so behind a proxy the
 * GitHub release download always times out (#1652). Bun's fetch already honors the proxy env.
 * Like hubFetch, this uses undici request() rather than undici fetch(), which stalls under Bun.
 */
export function releaseFetchFor(env, isBun = typeof process.versions['bun'] === 'string') {
    if (isBun || !hasProxyEnv(env))
        return globalThis.fetch;
    const dispatcher = proxyAgentFor({
        httpProxy: envValue(env, 'HTTP_PROXY'),
        httpsProxy: envValue(env, 'HTTPS_PROXY') ?? envValue(env, 'HTTP_PROXY'),
        noProxy: envValue(env, 'NO_PROXY'),
    });
    return async (input, init) => {
        try {
            return await requestFollowingRedirects(new URL(input), dispatcher, init?.signal);
        }
        catch (error) {
            if (init?.signal?.aborted)
                throw error;
            throw new TypeError('fetch failed', { cause: error });
        }
    };
}