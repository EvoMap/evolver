import { hub as hubNs, reference } from '@evomap/evolver-core';
import { type HubFetch } from './hubFetch.js';
export interface PublicBountyDeps {
    http: HubFetch;
    senderId: () => string | undefined;
    referenceScope: reference.ReferenceSessionScope;
    submitLegacyQuestion: (question: hubNs.HubQuestion) => Promise<hubNs.QuestionSubmitReceipt[]>;
    fetchAssetById: (assetId: string, options?: hubNs.FetchAssetByIdOptions) => Promise<hubNs.AssetRecord | null>;
    isDryRun: () => boolean;
}
/** Parse optional `bounty_fallback` metadata from a zero-hit `/a2a/fetch` response. Returns undefined when absent. */
export declare function parseBountyFallbackHint(body: Record<string, unknown>): hubNs.BountyFallbackHint | undefined;
export declare function createPublicBountyCapability(deps: PublicBountyDeps): hubNs.BountyCapability;