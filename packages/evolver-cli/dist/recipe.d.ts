import { assetstore, events, verify, hub as hubNs } from '@evomap/evolver-core';
import type { ConnectPublicOptions, PublicHubCapability } from '@evomap/evolver-adapter-public';
import { explicitRecipeHomes, type PublicHubCredentialOptions } from './publicHubCredentials.js';
import { type LocalPublishVerifierResolver } from './localPublishBinding.js';
export { explicitRecipeHomes };
export interface RecipeCliDeps {
    hub?: RecipeHub;
    store?: assetstore.AssetStoreProvider;
    env?: NodeJS.ProcessEnv;
    log?: (line: string) => void;
    err?: (line: string) => void;
    ingestor?: events.Ingestor;
    review?: assetstore.ReviewLedger;
    runValidation?: typeof verify.runSandboxedValidation;
    /** 仅可信宿主/test composition 可以提供；manifest 和外部 receipt 不能注入此授权。 */
    resolvePublishVerifier?: LocalPublishVerifierResolver;
    connectHub?: (opts: ConnectPublicOptions) => {
        hub: PublicHubCapability;
        auth: hubNs.AuthProvider;
    };
}
export interface RecipeHub {
    recipes?: hubNs.RecipeCapability;
    publish(bundle: assetstore.AssetRecord[]): Promise<hubNs.PublishReceipt>;
    hello?(opts: {
        rotate: boolean;
        evolverVersion?: string;
        preserveCredentials?: boolean;
    }): Promise<{
        ok: boolean;
        error?: string;
        nodeId?: string;
    }>;
}
type ParseResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
};
export interface RecipeHubEnvOptions extends PublicHubCredentialOptions {
    requireOAuthSenderId?: boolean;
}
export interface RecipeBuildOptions {
    sub: 'build';
    title: string;
    assetIds: string[];
    description?: string;
    pricePerExecution?: number;
    publish: boolean;
}
export interface RecipeReuseOptions {
    sub: 'reuse';
    recipeId: string;
    inputPayload: hubNs.RecipeJson;
    requestKey: string;
    maxCredits: number;
    executionMode: 'caller' | 'provider';
    jsonOut: boolean;
}
export interface RecipeFromSkillsOptions {
    sub: 'from-skills';
    manifestPath: string;
    publish: boolean;
    jsonOut: boolean;
    reverify?: boolean;
}
export interface RecipeSearchOptions {
    sub: 'search';
    q?: string;
    limit?: number;
    jsonOut: boolean;
}
export type RecipeOptions = RecipeBuildOptions | RecipeReuseOptions | RecipeFromSkillsOptions | RecipeSearchOptions;
export declare function runRecipeCommand(argv: readonly string[], deps?: RecipeCliDeps): Promise<number>;
export declare function hasPendingRecipeHubIdentity(hub: object): boolean;
export declare function ensureRecipeHubIdentity(hub: object): Promise<boolean>;
export declare function createRecipeHubFromEnv(env?: NodeJS.ProcessEnv, connectHub?: (opts: ConnectPublicOptions) => {
    hub: PublicHubCapability;
    auth: hubNs.AuthProvider;
}, opts?: RecipeHubEnvOptions): PublicHubCapability;
/** Opaque identity for resume isolation; raw credentials, account ids, and local paths never leave this helper. */
export declare function resolveRecipeHubResumeIdentityFingerprint(env: NodeJS.ProcessEnv, includeCredentialGeneration?: boolean, opts?: PublicHubCredentialOptions): string;
export declare function parseRecipeArgs(argv: readonly string[]): ParseResult<RecipeOptions>;