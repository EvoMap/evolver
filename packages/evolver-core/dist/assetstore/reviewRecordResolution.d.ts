import type { ReviewRecord } from './reviewLedger.js';
export declare const EXPERIENCE_PAUSED = "experience:paused";
export declare function isExperiencePause(record: ReviewRecord): boolean;
export declare const isReusePruneQuarantine: (rec: ReviewRecord) => boolean;
export declare const isDraftQuarantine: (rec: ReviewRecord) => boolean;
/** Return the prior `reuse-prune:` reason forgiven when an asset transitioned from `quarantined` to `approved`. */
export declare function forgivenReusePruneReason(record: {
    reason?: string;
} | null | undefined): string | undefined;
/** Which record wins for an asset_id: a human decision beats an auto-distill quarantine; post-approval reuse-prune can quarantine an approved asset; otherwise later wins. */
export declare function resolveReviewRecord(existing: ReviewRecord | undefined, next: ReviewRecord): ReviewRecord;