import { type assetstore, type ops } from '@evomap/evolver-core';
import type { VerificationContext, VerificationContextStore } from './observedEvidence.js';
import { type VerificationFailure } from './verificationFailure.js';
export declare const PUBLISH_QUEUE_ATTEMPTS = 2;
export declare const FAILED_QUEUE_ATTEMPTS = 2;
export declare const MAX_FAILED_ATTEMPTS: number;
export type CurationQueue = 'publish' | 'failed';
export declare const awaitsVerification: (context: VerificationContext) => boolean;
export declare const queueOf: (context: VerificationContext) => CurationQueue;
export declare const awaitsQueue: (context: VerificationContext, queue: CurationQueue) => boolean;
/** Whether a pass counts toward giving up: anything but a publication, a terminal result or a hold (see HELD_RESULTS). */
export declare function attemptOf(context: VerificationContext, outcome: string | VerificationFailure, now: Date): NonNullable<VerificationContext['lastAttempt']>;
export interface CurationStatus {
    publish_policy: assetstore.PublishMode;
    /** Present when the process was started with `--require-publish-policy`: publishing is pinned off for its lifetime. */
    publish_policy_required?: assetstore.RequiredPublishPolicy;
    publish_verifier: 'available' | 'unavailable';
    publish_verifier_reason?: 'read_only_isolation_unavailable';
    /** Admitted Genes still to be verified, in either queue. */
    awaiting_verification: number;
    /** The part of awaiting_verification the publish queue moved aside after PUBLISH_QUEUE_ATTEMPTS passes that did not publish. */
    failed_queue: number;
    published: number;
    /** Plans curation stopped rerunning after MAX_FAILED_ATTEMPTS passes that did not publish; a fresh observation retries it. */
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
/** The Genes the publish pass would quarantine from this summary: the same margin, so the failed queue never waits on one it will not. */
export declare function quarantinableGenes(summary: ops.ReuseOutcomeSummary): ReadonlySet<string>;