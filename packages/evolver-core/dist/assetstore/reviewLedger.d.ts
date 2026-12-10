export { forgivenReusePruneReason } from './reviewRecordResolution.js';
export type ReviewState = 'quarantined' | 'approved' | 'rejected';
export interface ReviewRecord {
    assetId: string;
    state: ReviewState;
    at: string;
    by?: string;
    reason?: string;
    /** Historical experience identity; never part of the content-addressed Gene. */
    operationId?: string;
    /** The staged audit attempt that wrote this reuse quarantine. */
    reuseAuditRevision?: string;
}
/** Optionally commit one reuse-quarantine append while its review observation is locked. */
export type ReuseQuarantineCommit = (assetId: string, expected: ReviewRecord | null, reason: string, append: (reuseAuditRevision?: string) => ReviewRecord) => ReviewRecord | null;
/** The record in force per asset_id for an append-ordered history, with the same precedence the ledger applies. */
export declare function resolveReviewHistory(history: readonly ReviewRecord[]): Map<string, ReviewRecord>;
/**
 * Append-only JSONL sidecar at <baseDir>/review.jsonl. An asset with no record is eligible by default.
 *
 * Human decisions outrank auto-distill quarantines regardless of append order. A reuse-prune quarantine
 * with new evidence can supersede approval, but not rejection or approval that forgave the same evidence.
 */
export declare class ReviewLedger {
    private readonly now;
    private readonly path;
    private readonly lockPath;
    private readonly index;
    private fileState;
    constructor(baseDir: string, now?: () => number);
    /** 只用于轮询变化提示；审批判断仍须读取加锁的权威 snapshot。 */
    revision(): string;
    private readRecords;
    private rebuildIndex;
    private refreshUnderLock;
    private withFreshRead;
    private appendUnderLock;
    /** Record a review-state for an asset_id (append-only; the JSONL history is the audit trail). */
    mark(rec: Omit<ReviewRecord, 'at'> & {
        at?: string;
    }): ReviewRecord;
    /** Quarantine an auto-distilled draft: its strategy must not enter a real run until reviewed. */
    quarantine(assetId: string, reason?: string): ReviewRecord;
    /**
     * Quarantine ONLY if the asset has no record yet — the atomic, reload-aware form `ingest --distill` uses so a
     * re-distill never re-quarantines a gene a human already approved/rejected. The check + append happen here as
     * one operation. Review resolution also lets approval outrank a later auto-distill quarantine.
     * Returns the surviving record (the existing decision, or the new quarantine).
     */
    quarantineIfAbsent(assetId: string, reason?: string): ReviewRecord;
    /** Approve ONLY if the asset has no record yet, so an earlier decision or reuse hold always stands. */
    approveIfAbsent(assetId: string, by: string, reason: string): ReviewRecord;
    private markIfAbsent;
    /** Human mutation with an atomic review/provenance fence; stale UI confirmations never override a later decision. */
    markIfCurrent(rec: Omit<ReviewRecord, 'at'>, expected: ReviewRecord | null, provenanceRevision: string): ReviewRecord;
    /** Explicit, audited approval (who/why) — flips a draft to eligible. */
    approve(assetId: string, by: string, reason: string): ReviewRecord;
    /** Approve only the unchanged draft quarantine the caller observed, so a decision or reuse hold always stands. */
    approveIfCurrent(expected: ReviewRecord, by: string, reason: string): boolean;
    /** Write an automatic reuse decision only for the current review observation. */
    quarantineReuseIfCurrent(assetId: string, expected: ReviewRecord | null, reason: string, commit?: ReuseQuarantineCommit): ReviewRecord | null;
    /** Release only the unchanged automatic reuse quarantine presented to the operator. */
    approveReuseQuarantine(expected: ReviewRecord, by: string, reason: string): ReviewRecord;
    /** Explicit, audited rejection (who/why) — a reviewed terminal state that stays out of runs. */
    reject(assetId: string, by: string, reason: string): ReviewRecord;
    get(assetId: string): ReviewRecord | null;
    /** Every review record in append order, optionally for one asset_id: the audit trail behind `get()`. */
    history(assetId?: string): ReviewRecord[];
    /**
     * Every recorded review decision (resolved, reload-aware). The authoritative source of which assets are
     * quarantined/approved/rejected — a queue/UI must read pending state from HERE, not by scanning a truncated
     * asset list, so a draft awaiting approval is never missed behind a store-list cutoff.
     */
    records(): ReviewRecord[];
    /** One linearizable review snapshot for bounded batch readers. */
    snapshot(): ReadonlyMap<string, ReviewRecord>;
    /** Fresh prompt-time eligibility; a busy writer fails closed instead of blocking the event loop. */
    snapshotNow(): ReadonlyMap<string, ReviewRecord>;
    /** Check availability before external work. A later asset decision still requires a fresh snapshot. */
    assertReadableNow(): void;
    /** No record → approved (default eligible); a record → approved only when its state is 'approved'. */
    isApproved(assetId: string): boolean;
    /**
     * True only when a human approval record exists. Safety-sensitive consumers such as AntiGene warning
     * injection must fail closed when review state is absent; unlike cycle/migrate-authored Genes, an unreviewed
     * negative-memory asset must never inherit the ledger's backward-compatible "no record = eligible" default.
     */
    isExplicitlyApproved(assetId: string): boolean;
    /** Run one synchronous side effect while an explicit approval still owns the review lock. */
    withExplicitApproval<T extends string>(assetId: string, effect: () => T): T | undefined;
}