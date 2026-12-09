import { type BountyFromMissRequest, type BountySanitizeResult, type SanitizedBountyFromMissRequest } from './bountyFallback.js';
export interface BountySanitizeOptions {
    env?: Record<string, string | undefined>;
}
export declare const LOCAL_PATH_PLACEHOLDER = "<local-path>";
export declare const PRIVATE_IP_PLACEHOLDER = "<private-ip>";
/** Match only the lookup values that can also appear in a sanitized bounty preview. */
export declare function sanitizeBountyLookupScope(input: {
    text?: string;
    signalsAny?: readonly string[];
}, env: Record<string, string | undefined>): Pick<SanitizedBountyFromMissRequest, 'query' | 'signals'> | undefined;
/**
 * Strict fail-closed sanitizer for fetch-miss bounty escalation.
 * - Rejects raw secrets/credentials/env leaks and raw tool-result/transcript dumps (`**TOOLRESULT**`, `**ASSISTANT**`, etc.).
 * - Strips emails, absolute local filesystem paths (`/Users/...`, `C:\...`, etc.), and private IPs before egress.
 * - Re-scans the final sanitized payload and fails closed if any sensitive pattern remains.
 */
export declare function sanitizeBountyFromMissRequest(input: BountyFromMissRequest, options?: BountySanitizeOptions): BountySanitizeResult;