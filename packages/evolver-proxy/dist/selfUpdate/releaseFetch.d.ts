export type ReleaseFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
/**
 * Node's built-in fetch ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY=1, so behind a proxy the
 * GitHub release download always times out (#1652). Bun's fetch already honors the proxy env.
 * Like hubFetch, this uses undici request() rather than undici fetch(), which stalls under Bun.
 */
export declare function releaseFetchFor(env: Record<string, string | undefined>, isBun?: boolean): ReleaseFetch;