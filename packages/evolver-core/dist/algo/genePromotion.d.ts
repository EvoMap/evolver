import type { AssetStoreProvider } from '../assetstore/provider.js';
import { type ReuseQuarantineCommit, type ReviewRecord } from '../assetstore/reviewLedger.js';
import type { ReuseOutcomeSummary } from '../ops/reuseOutcomes.js';
export declare const DEFAULT_QUARANTINE_MIN_NEGATIVE = 3;
export declare const DEFAULT_QUARANTINE_MIN_STALE = 2;
export declare const DEFAULT_QUARANTINE_MIN_UNSAFE = 1;
export interface ReuseQuarantineAttempt {
    previous: ReviewRecord | null;
    reason: string;
}
export interface AutoQuarantineOptions {
    minNegative?: number;
    minStale?: number;
    minUnsafe?: number;
    /** When true, content-addressed `sha256:…` Hub genes not yet in the local store are still quarantined in ReviewLedger. */
    allowRemoteSha256?: boolean;
    /** Skip existing reuse or operator holds; an automatic draft quarantine may still become a reuse hold. */
    skipAlreadyWithheld?: boolean;
    /** Positive reuse evidence from the caller's durable receipt stream. */
    hasSuccessfulReuse?: (assetId: string) => boolean;
    /** A resolved candidate with independently confirmed positive reuse. */
    onSuccessfulReuse?: (assetId: string) => void;
    onUnresolvedCandidate?: (assetId: string) => void;
    /** Includes qualified candidates already withheld or whose quarantine has not been persisted. */
    onCandidate?: (assetId: string) => void;
    /** Allows a periodic caller to hold a failed candidate while processing the rest of the completed summary. */
    onQuarantineFailed?: (assetId: string, attempt?: ReuseQuarantineAttempt) => void;
    /** A qualified, resolved candidate whose current ReviewLedger record could not be read. */
    onQuarantineObservationFailed?: (assetId: string) => void;
    /** Resolved evidence is below the threshold or an authoritative hold already applies. */
    onQuarantineSettled?: (assetId: string, reviewHold?: ReviewRecord | null) => void;
    /** Approved evidence already covered by a failed audit write with a superseded review observation. */
    supersededAuditReason?: (assetId: string, observation: ReviewRecord | null) => string | undefined;
    commitReuseQuarantine?: ReuseQuarantineCommit;
    onQuarantined?: (assetId: string, info: {
        negative: number;
        stale: number;
        unsafe: number;
        ids: string[];
    }) => void;
}
export declare function quarantineMeetsMargin(counts: {
    success: number;
    negative: number;
    stale: number;
    unsafe: number;
}, opts?: Pick<AutoQuarantineOptions, 'minNegative' | 'minStale' | 'minUnsafe'>): boolean;
export declare function parseReusePruneCounts(reason: string | undefined): {
    negative: number;
    stale: number;
    unsafe: number;
} | undefined;
type ReuseQuarantineReview = {
    quarantine(assetId: string, reason?: string): unknown;
    get?(assetId: string): {
        state?: string;
        reason?: string;
    } | null;
};
export declare function autoQuarantineNegativeGenes(store: Pick<AssetStoreProvider, 'get' | 'list'> & {
    findByLogicalId?: AssetStoreProvider['findByLogicalId'];
}, review: ReuseQuarantineReview, summary: ReuseOutcomeSummary, opts?: AutoQuarantineOptions): Promise<string[]>;
export {};