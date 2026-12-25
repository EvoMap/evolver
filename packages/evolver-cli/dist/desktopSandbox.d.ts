export type DesktopCheckResult = 'cases_invalid' | 'example_failed' | 'boundary_failed' | 'sandbox_error' | 'passed';
type WorkerResponse = {
    version: 1;
    requestId: string;
    ok: true;
    result: DesktopCheckResult;
} | {
    version: 1;
    requestId: string;
    ok: false;
    error: string;
};
type WorkerKind = 'node-file' | 'embedded-binary';
type WorkerLauncher = (workerPath: string, request: string, requestId: string, kind?: WorkerKind) => Promise<WorkerResponse>;
export declare function createDesktopCheck(workerPath?: string, launch?: WorkerLauncher | undefined, kind?: WorkerKind): (source: unknown, cases: unknown) => Promise<DesktopCheckResult>;
export declare const desktopCheck: (source: unknown, cases: unknown) => Promise<DesktopCheckResult>;
export {};