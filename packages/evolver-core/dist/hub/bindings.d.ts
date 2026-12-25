import { type ReferenceScope } from '../reference/guard.js';
import { type AssetRecord } from '../assetstore/provider.js';
import type { HubCapability, HubBindings, PublishReceipt } from './capability.js';
import { type LeakCheckMode } from './sanitize.js';
/** publish 回执非 accepted → 抛此错; SyncEngine 据 terminal 决定是否重试. */
export declare class PublishRejectedError extends Error {
    readonly status: string;
    readonly terminal: boolean;
    readonly retryAfterMs?: number | undefined;
    readonly retryable?: boolean | undefined;
    readonly quarantineReceipt?: PublishReceipt['quarantineReceipt'];
    constructor(status: string, terminal: boolean, reason?: string, retryAfterMs?: number | undefined, retryable?: boolean | undefined, quarantineReceipt?: PublishReceipt['quarantineReceipt']);
}
/** makeHubBindings options. Pre-publish sanitize is on by default (both public + private adapters share this single chokepoint). */
export interface HubBindingsOptions {
    referenceScope?: ReferenceScope;
    /** Local asset authority may deny a valid bundle before the outbound projection. */
    verifyPublishScope?: (bundle: readonly AssetRecord[]) => Promise<void>;
    /** 由 composition root 从宿主 durable ledger 验证，不能把客户端 receipt 当作授权。 */
    verifyPublishBinding?: (bundle: readonly AssetRecord[], receipt: unknown) => void | Promise<void>;
    sanitize?: {
        /** Default true: deep-redact + leak-scan before egress. Off = raw publish (tests / special cases only). */
        enabled?: boolean;
        /** Source for the env reverse-scan + EVOLVER_LEAK_CHECK. Defaults to process.env. */
        env?: Record<string, string | undefined>;
        /** Override the leak-check mode (strict = refuse / warn = log only / off = skip scan). Defaults to reading env, which defaults to strict. */
        mode?: LeakCheckMode;
    };
}
/**
 * Internal publish-handler result. `submittedAssetIds` identifies the exact sanitized
 * content sent to the Hub, even when the Hub's accepted receipt omits asset ids.
 */
export interface PublishDispatchResult extends PublishReceipt {
    submittedAssetIds?: string[];
}
export declare function makeHubBindings(cap: HubCapability, options?: HubBindingsOptions): HubBindings;