import type { assetstore } from '@evomap/evolver-core';
import type { VerificationContext, VerificationContextStore } from './observedEvidence.js';
import { type VerificationFailure } from './verificationFailure.js';
export declare const MAX_FAILED_ATTEMPTS = 3;
export declare const awaitsVerification: (context: VerificationContext) => boolean;
/** A shutdown that cuts a rerun short says nothing about the plan, so only real failures count toward giving up. */
export declare function attemptOf(context: VerificationContext, outcome: string | VerificationFailure, now: Date): NonNullable<VerificationContext['lastAttempt']>;
export interface CurationStatus {
    publish_policy: assetstore.PublishMode;
    /** Present when the process was started with `--require-publish-policy`: publishing is pinned off for its lifetime. */
    publish_policy_required?: assetstore.RequiredPublishPolicy;
    publish_verifier: 'available' | 'unavailable';
    publish_verifier_reason?: 'read_only_isolation_unavailable';
    awaiting_verification: number;
    published: number;
    /** Plans curation stopped rerunning after MAX_FAILED_ATTEMPTS failures; a fresh observation of the method retries it. */
    gave_up_after_failures: number;
    last_attempt?: {
        gene_asset_id: string;
        result: string;
        at: string;
        failure?: VerificationFailure;
        failed_attempts?: number;
    };
}
/** Why admitted genes are or are not leaving this machine, for /proxy/status and the plugin's status command. */
export declare function curationStatus(contexts: VerificationContextStore, review: assetstore.ReviewLedger, verifierAvailable: boolean, publishMode?: assetstore.PublishMode, required?: assetstore.RequiredPublishPolicy): CurationStatus;