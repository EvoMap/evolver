import { type BountyFromMissRequest } from './bountyFallback.js';
export type BountySanitizeErrorCode = 'bounty_question_required' | 'bounty_question_too_long' | 'bounty_question_too_short' | 'bounty_invalid_amount' | 'bounty_invalid_signals' | 'bounty_invalid_idempotency_key' | 'bounty_secret_leak_blocked' | 'bounty_raw_dump_blocked' | 'bounty_post_sanitize_leak_blocked';
export interface SanitizedBountyFromMissRequest {
    question: string;
    signals: string[];
    amount: number;
    query?: string;
    idempotencyKey?: string;
}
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
export interface BountySanitizeOptions {
    env?: Record<string, string | undefined>;
}
export declare const LOCAL_PATH_PLACEHOLDER = "<local-path>";
export declare const PRIVATE_IP_PLACEHOLDER = "<private-ip>";
/**
 * Strict fail-closed sanitizer for fetch-miss bounty escalation.
 * - Rejects raw secrets/credentials/env leaks and raw tool-result/transcript dumps (`**TOOLRESULT**`, `**ASSISTANT**`, etc.).
 * - Strips emails, absolute local filesystem paths (`/Users/...`, `C:\...`, etc.), and private IPs before egress.
 * - Re-scans the final sanitized payload and fails closed if any sensitive pattern remains.
 */
export declare function sanitizeBountyFromMissRequest(input: BountyFromMissRequest, options?: BountySanitizeOptions): BountySanitizeResult;