export interface PhubProxyRestartOutcome {
    ok: boolean;
    action: 'ipc_restart' | 'lifecycle_start' | 'lifecycle_restart' | 'skipped' | 'failed';
    proxyUrl?: string;
    pid?: number;
    hubUrl?: string;
    hubSource?: string;
    nodeId?: string | null;
    hubAuthStatus?: string | null;
    lastSyncError?: string | null;
    error?: string;
}
export interface RestartProxyOptions {
    env: NodeJS.ProcessEnv;
    homeDir?: string;
    exists?: (p: string) => boolean;
    readFile?: (p: string) => string;
    fetchFn?: typeof globalThis.fetch;
    sleep?: (ms: number) => Promise<void>;
    expectedHubUrl?: string;
    expectExitPhub?: boolean;
}
export declare function canonicalizeHubUrl(raw: string): string;
export declare function isJsonContentType(contentType: string | null): boolean;
export declare function fetchJsonSafe(fetchFn: typeof globalThis.fetch, url: string, init?: RequestInit, timeoutMs?: number): Promise<{
    ok: true;
    status: number;
    body: Record<string, unknown>;
} | {
    ok: false;
    status: number;
    error: string;
}>;
export declare function readRunningProxyHubSource(opts: Pick<RestartProxyOptions, 'env' | 'homeDir' | 'exists' | 'readFile' | 'fetchFn'>): Promise<string | undefined>;
export declare function restartProxyAndVerify(opts: RestartProxyOptions): Promise<PhubProxyRestartOutcome>;