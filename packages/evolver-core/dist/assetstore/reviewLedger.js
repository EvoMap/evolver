// Review-state gate: `ingest --distill` mints UNPROVEN gene drafts from real sessions. Their CONTENT quality is
// unvetted (auto-extracted transcript excerpts), so — like a hub-ingested asset under provenance (#30) — a draft
// must not influence a real autonomous run until a human reviews it. Review-state is a SIDECAR keyed by asset_id,
// NOT a field on the asset: asset_id = sha256(canonicalize(asset)), and "has a human vetted this" metadata must
// not enter the content hash, or it would break content-addressing. Symmetric to provenance, but a DIFFERENT
// axis: provenance = trustworthy origin (anti-poisoning); review-state = vetted draft quality. The embed gate
// (#45 requireTrustedGene) only injects a gene's strategy when it is BOTH trusted-origin AND review-approved.
//
// Default (no record) = approved/eligible. Auto-distilled drafts and assets with qualifying negative reuse
// evidence receive explicit quarantine records.
import { join, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { acquireLock } from '../util/fileLock.js';
import { isDraftQuarantine, isReusePruneQuarantine, resolveReviewRecord } from './reviewRecordResolution.js';
import { appendUtf8Durable, assertAssetStoreDirectory, ensureAssetStoreDirectory, forEachUtf8LineRegular, regularFileFingerprint, withAssetStoreLock, } from './assetStoreStorage.js';
import { assertTrustSidecarHealthy, parseReviewRecord, } from './assetSidecarRecords.js';
export { forgivenReusePruneReason } from './reviewRecordResolution.js';
function immutableRecord(record) {
    return Object.freeze({ ...record });
}
/** The record in force per asset_id for an append-ordered history, with the same precedence the ledger applies. */
export function resolveReviewHistory(history) {
    const resolved = new Map();
    for (const record of history)
        resolved.set(record.assetId, resolveReviewRecord(resolved.get(record.assetId), record));
    return resolved;
}
/**
 * Append-only JSONL sidecar at <baseDir>/review.jsonl. An asset with no record is eligible by default.
 *
 * Human decisions outrank auto-distill quarantines regardless of append order. A reuse-prune quarantine
 * with new evidence can supersede approval, but not rejection or approval that forgave the same evidence.
 */
export class ReviewLedger {
    now;
    path;
    lockPath;
    index = new Map();
    fileState = null;
    constructor(baseDir, now = Date.now) {
        this.now = now;
        ensureAssetStoreDirectory(baseDir);
        this.path = join(baseDir, 'review.jsonl');
        this.lockPath = join(baseDir, '.assetstore.lock');
    }
    /** 只用于轮询变化提示；审批判断仍须读取加锁的权威 snapshot。 */
    revision() {
        assertAssetStoreDirectory(dirname(this.path));
        return regularFileFingerprint(this.path);
    }
    readRecords(state) {
        if (state === 'missing')
            return [];
        const records = [];
        let rows = 0;
        let corruptRows = 0;
        const scan = forEachUtf8LineRegular(this.path, (line) => {
            if (!line.trim())
                return;
            rows += 1;
            try {
                const record = parseReviewRecord(JSON.parse(line));
                if (record)
                    records.push(record);
                else
                    corruptRows += 1;
            }
            catch {
                corruptRows += 1;
            }
        });
        if (!scan.found)
            return [];
        assertTrustSidecarHealthy('review', {
            records,
            rows,
            validRows: records.length,
            corruptRows,
            unterminated: scan.bytes > 0 && !scan.endsWithNewline,
        });
        return records.map(immutableRecord);
    }
    rebuildIndex(state) {
        const next = resolveReviewHistory(this.readRecords(state));
        this.index.clear();
        for (const [assetId, record] of next)
            this.index.set(assetId, record);
        this.fileState = state;
    }
    refreshUnderLock() {
        const state = regularFileFingerprint(this.path);
        if (state !== this.fileState)
            this.rebuildIndex(state);
    }
    withFreshRead(read, waitForLock = true) {
        assertAssetStoreDirectory(dirname(this.path));
        return withAssetStoreLock(this.lockPath, () => {
            this.refreshUnderLock();
            return read(this.index);
        }, waitForLock ? {} : { acquireLock: (path) => acquireLock(path, { maxTries: 1, waitMs: 0 }) });
    }
    appendUnderLock(full) {
        if (full.reuseAuditRevision !== undefined && !parseReviewRecord(full))
            throw new Error('invalid_reuse_audit_record');
        appendUtf8Durable(this.path, `${JSON.stringify(full)}\n`);
        const frozen = immutableRecord(full);
        this.index.set(full.assetId, resolveReviewRecord(this.index.get(full.assetId), frozen));
        this.fileState = regularFileFingerprint(this.path);
        return this.index.get(full.assetId);
    }
    /** Record a review-state for an asset_id (append-only; the JSONL history is the audit trail). */
    mark(rec) {
        const full = { ...rec, at: rec.at ?? new Date(this.now()).toISOString() };
        assertAssetStoreDirectory(dirname(this.path));
        return withAssetStoreLock(this.lockPath, () => {
            this.refreshUnderLock();
            this.appendUnderLock(full);
            return immutableRecord(full);
        });
    }
    /** Quarantine an auto-distilled draft: its strategy must not enter a real run until reviewed. */
    quarantine(assetId, reason = 'auto-distilled — review before use') {
        return this.mark({ assetId, state: 'quarantined', reason });
    }
    /**
     * Quarantine ONLY if the asset has no record yet — the atomic, reload-aware form `ingest --distill` uses so a
     * re-distill never re-quarantines a gene a human already approved/rejected. The check + append happen here as
     * one operation. Review resolution also lets approval outrank a later auto-distill quarantine.
     * Returns the surviving record (the existing decision, or the new quarantine).
     */
    quarantineIfAbsent(assetId, reason = 'auto-distilled — review before use') {
        return this.markIfAbsent({ assetId, state: 'quarantined', reason });
    }
    /** Approve ONLY if the asset has no record yet, so an earlier decision or reuse hold always stands. */
    approveIfAbsent(assetId, by, reason) {
        return this.markIfAbsent({ assetId, state: 'approved', by, reason });
    }
    markIfAbsent(rec) {
        assertAssetStoreDirectory(dirname(this.path));
        return withAssetStoreLock(this.lockPath, () => {
            this.refreshUnderLock();
            return this.index.get(rec.assetId) ?? this.appendUnderLock({ ...rec, at: new Date(this.now()).toISOString() });
        });
    }
    /** Human mutation with an atomic review/provenance fence; stale UI confirmations never override a later decision. */
    markIfCurrent(rec, expected, provenanceRevision) {
        assertAssetStoreDirectory(dirname(this.path));
        return withAssetStoreLock(this.lockPath, () => {
            this.refreshUnderLock();
            const current = this.index.get(rec.assetId) ?? null;
            if (!isDeepStrictEqual(current, expected)
                || regularFileFingerprint(join(dirname(this.path), 'provenance.jsonl')) !== provenanceRevision) {
                throw new Error('experience_review_changed');
            }
            return this.appendUnderLock({ ...rec, at: new Date(this.now()).toISOString() });
        });
    }
    /** Explicit, audited approval (who/why) — flips a draft to eligible. */
    approve(assetId, by, reason) {
        return this.mark({ assetId, state: 'approved', by, reason });
    }
    /** Approve only the unchanged draft quarantine the caller observed, so a decision or reuse hold always stands. */
    approveIfCurrent(expected, by, reason) {
        if (!isDraftQuarantine(expected))
            return false;
        return this.withFreshRead((index) => {
            if (!isDeepStrictEqual(index.get(expected.assetId), expected))
                return false;
            this.appendUnderLock({ assetId: expected.assetId, state: 'approved', at: new Date(this.now()).toISOString(), by, reason });
            return true;
        });
    }
    /** Write an automatic reuse decision only for the current review observation. */
    quarantineReuseIfCurrent(assetId, expected, reason, commit) {
        assertAssetStoreDirectory(dirname(this.path));
        return withAssetStoreLock(this.lockPath, () => {
            this.refreshUnderLock();
            const current = this.index.get(assetId) ?? null;
            if (!isDeepStrictEqual(current, expected))
                return null;
            if (current?.state === 'rejected' || (current?.state === 'quarantined' && current.reason === reason))
                return current;
            const append = (reuseAuditRevision) => this.appendUnderLock({
                assetId, state: 'quarantined', at: new Date(this.now()).toISOString(), reason,
                ...(reuseAuditRevision === undefined ? {} : { reuseAuditRevision }),
            });
            if (!commit)
                return append();
            let appendAvailable = true;
            try {
                return commit(assetId, expected, reason, (reuseAuditRevision) => {
                    if (!appendAvailable)
                        throw new Error('reuse_quarantine_append_unavailable');
                    appendAvailable = false;
                    return append(reuseAuditRevision);
                });
            }
            finally {
                appendAvailable = false;
            }
        });
    }
    /** Release only the unchanged automatic reuse quarantine presented to the operator. */
    approveReuseQuarantine(expected, by, reason) {
        assertAssetStoreDirectory(dirname(this.path));
        return withAssetStoreLock(this.lockPath, () => {
            this.refreshUnderLock();
            const current = this.index.get(expected.assetId);
            if (!current || !isReusePruneQuarantine(current) || !isDeepStrictEqual(current, expected)) {
                throw new Error('reuse_quarantine_changed');
            }
            return this.appendUnderLock({ assetId: expected.assetId, state: 'approved', at: new Date(this.now()).toISOString(), by, reason });
        });
    }
    /** Explicit, audited rejection (who/why) — a reviewed terminal state that stays out of runs. */
    reject(assetId, by, reason) {
        return this.mark({ assetId, state: 'rejected', by, reason });
    }
    get(assetId) {
        return this.withFreshRead((index) => index.get(assetId) ?? null);
    }
    /** Every review record in append order, optionally for one asset_id: the audit trail behind `get()`. */
    history(assetId) {
        assertAssetStoreDirectory(dirname(this.path));
        return withAssetStoreLock(this.lockPath, () => this.readRecords(regularFileFingerprint(this.path))
            .filter((record) => assetId === undefined || record.assetId === assetId));
    }
    /**
     * Every recorded review decision (resolved, reload-aware). The authoritative source of which assets are
     * quarantined/approved/rejected — a queue/UI must read pending state from HERE, not by scanning a truncated
     * asset list, so a draft awaiting approval is never missed behind a store-list cutoff.
     */
    records() {
        return [...this.snapshot().values()];
    }
    /** One linearizable review snapshot for bounded batch readers. */
    snapshot() {
        return this.withFreshRead((index) => new Map(index));
    }
    /** Fresh prompt-time eligibility; a busy writer fails closed instead of blocking the event loop. */
    snapshotNow() {
        return this.withFreshRead((index) => new Map(index), false);
    }
    /** Check availability before external work. A later asset decision still requires a fresh snapshot. */
    assertReadableNow() {
        this.withFreshRead(() => undefined, false);
    }
    /** No record → approved (default eligible); a record → approved only when its state is 'approved'. */
    isApproved(assetId) {
        return this.withFreshRead((index) => {
            const r = index.get(assetId);
            return r ? r.state === 'approved' : true;
        });
    }
    /**
     * True only when a human approval record exists. Safety-sensitive consumers such as AntiGene warning
     * injection must fail closed when review state is absent; unlike cycle/migrate-authored Genes, an unreviewed
     * negative-memory asset must never inherit the ledger's backward-compatible "no record = eligible" default.
     */
    isExplicitlyApproved(assetId) {
        return this.withFreshRead((index) => index.get(assetId)?.state === 'approved');
    }
    /** Run one synchronous side effect while an explicit approval still owns the review lock. */
    withExplicitApproval(assetId, effect) {
        return this.withFreshRead((index) => index.get(assetId)?.state === 'approved' ? effect() : undefined);
    }
}