import type { AssetCallLog } from './assetCallLog.js';
import type { ReviewSubmissionResult } from './capability.js';
import { type ReviewHistoryStore } from './hubReviewHistory.js';
export { FileReviewHistory, type FileReviewHistoryOptions, type ReviewHistoryStore } from './hubReviewHistory.js';
export interface ReviewOutcome {
    status?: string;
    score?: number;
    staleSignal?: string;
    reason?: string;
}
export interface ConstraintCheck {
    violations?: readonly unknown[];
}
export declare const DEFAULT_REVIEW_COOLDOWN_MS: number;
/** Submit a review to the Hub. Failed results can carry authoritative delivery evidence. */
export type ReviewSubmitter = (assetId: string, review: {
    sender_id?: string;
    rating: number;
    content: string;
}) => Promise<ReviewSubmissionResult>;
/** Derive a 1-5 rating from the cycle outcome. success→{5 if score≥0.85 else 4}; stale/unsafe→1; failure→{1 if constraint-violating else 2}. */
export declare function deriveRating(outcome?: ReviewOutcome, constraintCheck?: ConstraintCheck): number;
export interface ReviewContentParams {
    outcome?: ReviewOutcome;
    gene?: {
        id?: string;
        category?: string;
    };
    signals?: readonly string[];
    blast?: {
        files?: number;
        lines?: number;
    };
    sourceType?: string;
    environment?: {
        os?: string;
        runtime?: string;
        model?: string;
    };
}
/** Human-readable review body summarising the reuse outcome (capped 2000 chars). */
export declare function buildReviewContent(params: ReviewContentParams): string;
export interface SubmitHubReviewDeps {
    submit: ReviewSubmitter;
    history?: ReviewHistoryStore;
    assetLog?: Pick<AssetCallLog, 'append'>;
    senderId?: string;
    now?: () => number;
}
export interface SubmitHubReviewParams {
    reusedAssetId: string;
    /** Only 'reused' / 'reference' / 'reuse_result' are hub-sourced (others are skipped). */
    sourceType: string;
    outcome?: ReviewOutcome;
    gene?: {
        id?: string;
        category?: string;
    };
    signals?: readonly string[];
    blast?: {
        files?: number;
        lines?: number;
    };
    constraintCheck?: ConstraintCheck;
    environment?: {
        os?: string;
        runtime?: string;
        model?: string;
    };
    runId?: string | null;
}
export interface SubmitHubReviewResult {
    submitted: boolean;
    reason?: string;
    rating?: number;
    asset_id?: string;
    cooldown?: 'pending' | 'unavailable';
}
/**
 * Submit a usage-verified review for a reused hub asset. Skips when: not hub-sourced, no asset id, or already
 * reviewed. Never throws — a transport error is logged and swallowed (solidify must not be affected).
 */
export declare function submitHubReview(deps: SubmitHubReviewDeps, params: SubmitHubReviewParams): Promise<SubmitHubReviewResult>;