type Result = 'cases_invalid' | 'example_failed' | 'boundary_failed' | 'sandbox_error' | 'passed';
export declare function evaluateDesktopCheck(source: unknown, cases: unknown): Promise<Result>;
export declare function runDesktopSandboxWorker(): Promise<number>;
export {};