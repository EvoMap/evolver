import type { AssetStoreProvider } from '../assetstore/provider.js';
import { ReviewLedger, type ReuseQuarantineCommit, type ReviewRecord } from '../assetstore/reviewLedger.js';
import { type GeneLearningView } from '../assetstore/learningHistory.js';
import type { ReuseOutcomeSummary } from '../ops/reuseOutcomes.js';
export interface AutoPromoteOptions {
    /** Min real (value-producing) successes — with ZERO failures — before a quarantined draft is auto-approved. */
    minSuccess?: number;
    /** Who/why stamp for the audited approval. Defaults to the auto-promoter. */
    by?: string;
    /** Current reuse policy, checked before replacing the probation record. */
    mayPromote?: (assetId: string) => boolean;
}
/** The default proven-success bar. Symmetric to reuse-report's prune threshold (a few clean signals, not one). */
export declare const DEFAULT_PROMOTE_MIN_SUCCESS = 3;
/**
 * The single promote predicate: a quarantined gene auto-promotes iff it has ZERO failures AND at least minSuccess
 * real (value-producing) successes. Inert (zero-work) successes are excluded by aggregateLearningHistory, so they
 * never count here. Every surface that judges promote-eligibility (auto-promote, reuse-report --promote, the
 * review listing) MUST route through this so they cannot diverge — e.g. a gene the review view labels "healthy"
 * by success-rate but that still has a failure must read as NOT promotable here.
 */
export declare function probationWouldPromote(view: {
    success: number;
    failed: number;
}, minSuccess?: number): boolean;
/**
 * The evidence promotion is judged on: the Gene's reuse outcomes only. The Capsule distillation wrote for the session it
 * distilled is left out — its failure records how that session ended, so counting it would keep every Gene that came out
 * of a session with a failing check from ever reaching the zero-failure bar. Every surface that shows promote-eligibility
 * reads this view, so the listing and the promoter agree.
 */
export declare function aggregatePromotionEvidence(store: AssetStoreProvider, geneId: string): Promise<GeneLearningView>;
/** A quarantined gene's evidence so far, measured against the promote threshold. Read-only: this is what the
 *  daemon's auto-promote tick decides on, surfaced so an operator can SEE the probation pool before flipping
 *  EVOLVER_GENE_PROBATION on. `wouldPromote` is the exact predicate autoPromoteProbationGenes acts on. */
export interface ProbationStatus {
    assetId: string;
    geneId: string;
    success: number;
    failed: number;
    inert: number;
    total: number;
    /** The bar this status was scored against (echoes the option for display). */
    minSuccess: number;
    /** True iff this gene would be auto-approved right now (0 failures AND success >= minSuccess). */
    wouldPromote: boolean;
}
/**
 * Read-only scan of the review ledger: for every QUARANTINED gene, derive its learning evidence and whether it
 * meets the promote bar right now. The single source of truth for the promote predicate — autoPromoteProbationGenes
 * acts on exactly this, and reuse-report --promote displays it. Never mutates the ledger.
 */
export declare function scanProbationGenes(store: AssetStoreProvider, review: ReviewLedger, opts?: Pick<AutoPromoteOptions, 'minSuccess'>): Promise<ProbationStatus[]>;
/**
 * Scan the review ledger for quarantined genes and auto-approve those whose cycle outcomes prove their value
 * (>= minSuccess real successes AND 0 failures). Returns the asset_ids promoted. Never promotes a gene with any
 * failure, nor one whose only "successes" were inert. Idempotent: an already-approved/rejected gene is skipped.
 */
export declare function autoPromoteProbationGenes(store: AssetStoreProvider, review: ReviewLedger, opts?: AutoPromoteOptions): Promise<string[]>;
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
    /** Skip existing reuse or operator holds. A probation quarantine still permits limited trial reuse. */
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