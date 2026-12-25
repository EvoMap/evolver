export declare const PHUB_ACTIVE_ENV_FILENAME = "phub-active.env";
export type EnvFileSource = 'env_file' | 'phub_active';
export interface EnvFileLoadResult {
    loaded: boolean;
    path?: string;
    keys: string[];
    source?: EnvFileSource;
    error?: string;
}
export declare function resolvePhubActiveEnvPath(env?: Record<string, string | undefined>, homeDir?: string): string;
export declare function expandHomePath(path: string): string;
export declare function parseEnvFile(raw: string): Record<string, string>;
export declare function loadEnvFile(path: string, env?: Record<string, string | undefined>, options?: {
    preserveExisting?: boolean;
    source?: EnvFileSource;
    allowedKeyPattern?: RegExp;
}): EnvFileLoadResult;
export declare function loadEnvFileFromEnv(env?: Record<string, string | undefined>): EnvFileLoadResult;
export declare function loadEnvFileFromEnvOrThrow(env?: Record<string, string | undefined>): EnvFileLoadResult;