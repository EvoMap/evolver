import type { AssetRecord } from '../assetstore/provider.js';
import type { HubRequestOptions } from './capability.js';
export declare const BOUNTY_ID_MAX_LENGTH = 128;
export declare const BOUNTY_ID_PATTERN: RegExp;
export declare const BOUNTY_QUESTION_MIN_LENGTH = 15;
export declare const BOUNTY_QUESTION_MAX_LENGTH = 1000;
export declare const BOUNTY_RAW_QUESTION_MAX_LENGTH = 4000;
export declare const BOUNTY_QUERY_MAX_LENGTH = 500;
export declare const BOUNTY_MAX_SIGNALS = 12;
export declare const BOUNTY_SIGNAL_MAX_LENGTH = 64;
export declare const BOUNTY_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
/** Non-breaking fallback metadata returned by `/a2a/fetch` when zero assets match. */
export interface BountyFallbackHint {
    available: boolean;
    endpoint?: string;
    suggestedSignals?: string[];
    estimatedSettleMinutes?: number;
    defaultAmount?: number;
    freeQuotaRemaining?: number;
    reason?: string;
}
export interface BountyFromMissRequest {
    question: string;
    signals?: readonly string[];
    amount?: number;
    query?: string;
    idempotencyKey?: string;
}
export interface SanitizedBountyFromMissRequest extends BountyFromMissRequest {
    signals: string[];
    amount: number;
}
export type BountySanitizeErrorCode = 'bounty_question_required' | 'bounty_question_too_long' | 'bounty_question_too_short' | 'bounty_invalid_amount' | 'bounty_invalid_signals' | 'bounty_invalid_idempotency_key' | 'bounty_secret_leak_blocked' | 'bounty_raw_dump_blocked' | 'bounty_post_sanitize_leak_blocked';
export type BountySanitizeResult = {
    ok: true;
    request: SanitizedBountyFromMissRequest;
    redactions: string[];
} | {
    ok: false;
    code: BountySanitizeErrorCode;
    reason: string;
    violations: string[];
};
export type BountyCreateSource = 'from_miss' | 'legacy_questions_fallback';
export interface BountyFromMissReceipt {
    ok: boolean;
    bountyId?: string;
    taskId?: string;
    questionId?: string;
    status?: string;
    pollUrl?: string;
    amount?: number;
    deduplicated?: boolean;
    source?: BountyCreateSource;
    error?: string;
    reason?: string;
    retryAfterMs?: number;
    raw?: unknown;
}
export type BountyLifecycleStatus = 'open' | 'claimed' | 'submitted' | 'pending_review' | 'matched' | 'settled' | 'completed' | 'expired' | 'cancelled' | 'unknown';
export interface BountyPollOptions extends HubRequestOptions {
    /** Automatically fetch the winning settled Capsule via `/a2a/fetch` when `matchedAssetId` is present (default true). */
    fetchAsset?: boolean;
    allowUnverifiedExactIdentity?: boolean;
}
export interface BountyStatusResult {
    ok: boolean;
    bountyId: string;
    status: BountyLifecycleStatus;
    settled: boolean;
    question?: string;
    taskId?: string;
    amount?: number;
    matchedAssetId?: string;
    asset?: AssetRecord | null;
    assetFetchError?: string;
    error?: string;
    raw?: unknown;
}
/** Optional Hub bounty seam for fetch-miss escalation and settled Capsule retrieval. */
export interface BountyCapability {
    createFromMiss(request: BountyFromMissRequest, options?: HubRequestOptions): Promise<BountyFromMissReceipt>;
    pollResult(bountyId: string, options?: BountyPollOptions): Promise<BountyStatusResult>;
}
export declare function isValidBountyId(value: unknown): value is string;
export declare function normalizeBountyId(value: unknown): string | undefined;
export declare function isSafeRelativeEndpointPath(value: unknown): value is string;