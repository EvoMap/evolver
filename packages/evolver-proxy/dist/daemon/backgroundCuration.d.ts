import { algo, assetstore, ops, type hub as hubNs, type verify } from '@evomap/evolver-core';
import { type VerificationContextStore } from './observedEvidence.js';
export declare const CURATION_INTERVAL_MS: number;
export declare const CURATION_IDLE_MS: number;
export declare const CURATION_POLL_MS = 30000;
export declare const PROXY_ADMISSION = "proxy-admission";
export type ExecutionVerifier = (input: hubNs.ConversationDistillInput, signal: AbortSignal) => Promise<hubNs.ConversationDistillVerifiedExecution | null>;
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
}
export interface CurationDeps {
    store: assetstore.AssetStoreProvider;
    review: assetstore.ReviewLedger;
    contexts: VerificationContextStore;
    /** Absent where read-only isolation is unavailable: genes then wait, never published unverified. */
    verifierForRoot: ((root: string, plan?: VerificationPlan) => ExecutionVerifier) | undefined;
    verify: (body: hubNs.ConversationDistillInput, verifier: ExecutionVerifier, planDigest: string) => Promise<hubNs.ConversationDistillVerifiedExecution | undefined>;
    enqueue: (body: hubNs.ConversationDistillInput, verified: hubNs.ConversationDistillVerifiedExecution, planDigest: string, commit: CuratedMailboxCommit, expectedGeneAssetId: string) => Promise<CuratedPublication>;
    /** Absent where drafts are never offered to the Hub's trial. */
    submitCandidate?: (geneAssetId: string, draftCapsuleAssetId: string, commit: CuratedMailboxCommit) => Promise<CuratedPublication>;
    now: () => Date;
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
export interface CurationStatus {
    publish_policy: assetstore.PublishMode;
    /** Present when the process was started with `--require-publish-policy`: publishing is pinned off for its lifetime. */
    publish_policy_required?: assetstore.RequiredPublishPolicy;
    publish_verifier: 'available' | 'unavailable';
    publish_verifier_reason?: 'read_only_isolation_unavailable';
    awaiting_verification: number;
    published: number;
    last_attempt?: {
        gene_asset_id: string;
        result: string;
        at: string;
    };
}
/** Why admitted genes are or are not leaving this machine, for /proxy/status and the plugin's status command. */
export declare function curationStatus(contexts: VerificationContextStore, review: assetstore.ReviewLedger, verifierAvailable: boolean, publishMode?: assetstore.PublishMode, required?: assetstore.RequiredPublishPolicy): CurationStatus;