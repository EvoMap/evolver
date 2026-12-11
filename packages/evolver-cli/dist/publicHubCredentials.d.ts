export interface PublicHubCredentials {
    evomapDir: string;
    nodeSecret?: string;
    nodeSecretVersion?: number;
    senderId?: string;
    rotatePersistDir: string;
}
export interface PublicHubCredentialOptions {
    /** Prefer an authenticated OAuth token.json over ambient stored/legacy node secrets (explicit env secrets still win). */
    preferOAuthOverAmbientLegacy?: boolean;
}
/**
 * The EXPLICIT home overrides (EVOMAP_HOME / EVOMAP_DIR / EVOLVER_HOME) honored by the Hub credential layer,
 * resolved purely from the passed env with no process.env fallback.
 */
export declare function explicitRecipeHomes(env: NodeJS.ProcessEnv): string[];
export declare function readLegacyNodeId(evomapDir: string): string | undefined;
/** Resolve public Hub credentials across explicit env vars, proxy store, legacy files, and OAuth token.json. */
export declare function resolvePublicHubCredentials(env: NodeJS.ProcessEnv, opts?: PublicHubCredentialOptions): PublicHubCredentials;
/** Persist a Hub-rotated legacy node secret to both the proxy store and best-effort legacy files. */
export declare function persistRotatedNodeSecret(secret: string, version: number | undefined, nodeId: string | undefined, env: NodeJS.ProcessEnv, legacyDir: string): void;
/** Persist a Hub-discovered node_id to both the proxy store and the legacy identity file. */
export declare function persistRecipeNodeId(nodeId: string, env: NodeJS.ProcessEnv, legacyDir: string): void;
/** Persist an updated node_secret_version to both the proxy store and legacy files. */
export declare function persistNodeSecretVersion(version: number | undefined, env: NodeJS.ProcessEnv, legacyDir: string): void;