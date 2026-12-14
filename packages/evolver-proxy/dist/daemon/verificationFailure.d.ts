import type { verify } from '@evomap/evolver-core';
export type VerificationFailureReason = 'check_failed' | 'checks_skipped' | 'sandbox_failed' | 'timeout' | 'aborted' | 'verifier_refused' | 'evidence_mismatch' | 'verifier_error';
/** Why a host rerun did not vouch for a plan: what the operator needs to tell a broken check from a broken copy. */
export interface VerificationFailure {
    failed: true;
    reason: VerificationFailureReason;
    check?: string;
    exit?: number | null;
    output?: string;
}
export declare function verificationFailure(reason: VerificationFailureReason, detail?: Omit<VerificationFailure, 'failed' | 'reason'>): VerificationFailure;
export declare function isVerificationFailure(value: unknown): value is VerificationFailure;
export declare function sandboxFailureOf(result: verify.SandboxedValidationResult, scrub: (text: string) => string): VerificationFailure;