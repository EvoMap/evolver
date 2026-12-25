import { algo, assetstore, ops, type hub as hubNs, type verify } from '@evomap/evolver-core';
import { type DeliveryStateOf } from './curationReceipts.js';
import { type VerificationContextStore } from './observedEvidence.js';
import { type VerificationFailure } from './verificationFailure.js';
export declare const CURATION_INTERVAL_MS: number;
export declare const CURATION_IDLE_MS: number;
export declare const CURATION_POLL_MS = 30000;
export declare const FAILED_QUEUE_INTERVAL_MS: number;
export type ExecutionVerifier = (input: hubNs.ConversationDistillInput, signal: AbortSignal) => Promise<hubNs.ConversationDistillVerifiedExecution | VerificationFailure | null>;
export interface CuratedPublication {
    queued: boolean;
    reason?: string;
    envelopeId?: string;
    assetIds?: string[];
}
export type CuratedMailboxCommit = (send: () => boolean) => 'stored' | 'not_stored' | 'review_not_approved' | 'verification_plan_changed' | 'publish_policy_manual' | 'reuse_quarantine_pending';
/** Where each check runs inside the copy, and which project lends the copy its installed dependencies. */
export interface VerificationPlan {
    checks: readonly verify.ObservedCheck[];
    dependencySourceRoot: string;
    checkTimeoutMs: number;
}
export interface CurationDeps {
    store: assetstore.AssetStoreProvider;
    review: assetstore.ReviewLedger;
    contexts: VerificationContextStore;
    /** Absent where read-only isolation is unavailable: genes then wait, never published unverified. */
    verifierForRoot: ((root: string, plan?: VerificationPlan) => ExecutionVerifier) | undefined;
    verify: (body: hubNs.ConversationDistillInput, verifier: ExecutionVerifier, planDigest: string, timeoutMs: number) => Promise<hubNs.ConversationDistillVerifiedExecution | VerificationFailure>;
    enqueue: (body: hubNs.ConversationDistillInput, verified: hubNs.ConversationDistillVerifiedExecution, planDigest: string, commit: CuratedMailboxCommit, expectedGeneAssetId: string) => Promise<CuratedPublication>;
    /** Absent where drafts are never offered to the Hub's trial. */
    submitCandidate?: (geneAssetId: string, draftCapsuleAssetId: string, commit: CuratedMailboxCommit) => Promise<CuratedPublication>;
    now: () => Date;
    /** Absent where the mailbox is not readable: publication marks then stand as written. */
    deliveryStateOf?: DeliveryStateOf;
    scratchDir?: string;
    /** The node's publish policy, reread every pass; `manual` keeps promotion but never enqueues a publish. */
    publishMode?: () => assetstore.PublishMode;
    /** Complete reuse-outcome rollup used to establish eligibility for the tick. */
    readReuseSummary: () => Promise<ops.ReuseOutcomeSummary> | ops.ReuseOutcomeSummary;
    hasSuccessfulReuse?: (assetId: string) => boolean;
    hasPendingReuseHold?: (assetId: string) => boolean;
    supersededAuditReason?: NonNullable<algo.AutoQuarantineOptions['supersededAuditReason']>;
    commitReuseQuarantine?: assetstore.ReuseQuarantineCommit;
    onQuarantineFailed?: (assetId: string, attempt: algo.ReuseQuarantineAttempt) => void;
    onQuarantineObservationFailed?: (assetId: string) => void;
    onQuarantineSettled?: NonNullable<algo.AutoQuarantineOptions['onQuarantineSettled']>;
    onQuarantined?: (assetId: string) => void;
    onSuccessfulReuse?: (assetId: string) => void;
}
export interface CurationReport {
    promoted: string[];
    quarantined?: string[];
    quarantineIncomplete?: true;
    quarantineIncompleteCause?: string;
    attempted?: {
        geneAssetId: string;
        result: string;
    };
}
/**
 * One idle pass: resolve reuse holds, then release legacy admission holds and publish at most one verified Gene.
 * Every refusal leaves the Gene local and is retried on a later pass.
 */
export declare function runCurationTick(deps: CurationDeps): Promise<CurationReport>;
/**
 * One idle pass of the failed queue: rerun one Gene the publish queue moved aside, on the longer budget. It runs on its
 * own schedule so a slow suite never holds the publish queue. The reuse quarantine stays the publish pass's job; a Gene
 * the latest reuse summary would quarantine waits for that pass. A summary that cannot be read throws, so the caller
 * records why the pass ran nothing.
 */
export declare function runFailedQueueTick(deps: CurationDeps): Promise<Pick<CurationReport, 'attempted'>>;