import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { algo, assetstore, ops, wire } from '@evomap/evolver-core';
import { createRecordedCheckout, RecordedTreeMismatch } from './curationGit.js';
import { hasVerificationPlan } from './observedEvidence.js';
export const CURATION_INTERVAL_MS = 10 * 60_000;
export const CURATION_IDLE_MS = 2 * 60_000;
// Host relays reach the Proxy every minute or two; checking only at each interval boundary would almost always land
// inside their activity, so the quiet window is polled for and a run still starts at most once per interval.
export const CURATION_POLL_MS = 30_000;
export const PROXY_ADMISSION = 'proxy-admission';
// Proxies before admission approved its distillations wrote this hold; it is released like a fresh admission.
const LEGACY_ADMISSION_HOLD = 'host-observed distillation — on trial until promoted';
function geneDigest(gene) {
    return wire.canonicalize(gene);
}
async function withValidationCopy(context, scratchDir, use) {
    let parent;
    try {
        let copy;
        try {
            parent = mkdtempSync(join(scratchDir, 'evolver-validation-'));
            copy = await createRecordedCheckout(context, parent);
        }
        catch (error) {
            return error instanceof RecordedTreeMismatch ? 'not_reproducible' : 'git_setup_failed';
        }
        return await use(copy);
    }
    finally {
        if (parent)
            rmSync(parent, { recursive: true, force: true });
    }
}
function verifiedCapsule(context, gene, calls) {
    const { capsule } = algo.solidify({
        geneId: context.geneId,
        trigger: Array.isArray(gene['signals_match']) ? gene['signals_match'].map(String).slice(0, 8) : [],
        summary: `Host-verified validation of ${context.geneId}`,
        confidence: 0.9,
        outcome: { status: 'success', score: 0.9 },
        proofOfWork: { kind: 'tool_call_trace', tool_call_trace: { calls, ref: 'host-verified' } },
        strongEvidence: true,
    });
    return capsule;
}
const TERMINAL_RESULTS = new Set(['not_reproducible', 'new_failures', 'verification_plan_unavailable', 'already_queued']);
const RERUN_UNAVAILABLE = new Set(['not_reproducible', 'git_setup_failed']);
const awaitsVerification = (context) => !context.published && !TERMINAL_RESULTS.has(context.lastAttempt?.result ?? '');
async function pendingCandidate(deps) {
    const curable = (context) => (hasVerificationPlan(context) && deps.verifierForRoot !== undefined)
        || candidateOf(deps, context) !== undefined;
    const queue = deps.contexts.list()
        .filter((context) => awaitsVerification(context) && curable(context))
        .sort((a, b) => (a.lastAttempt?.at ?? '').localeCompare(b.lastAttempt?.at ?? ''));
    for (const context of queue) {
        if (deps.hasPendingReuseHold?.(context.geneAssetId))
            continue;
        if (deps.review.get(context.geneAssetId)?.state !== 'approved')
            continue;
        const gene = await deps.store.get(context.geneAssetId);
        if (gene?.type === 'Gene')
            return { context, gene };
    }
    return undefined;
}
function currentObservation(contexts, attempted) {
    const current = contexts.get(attempted.geneAssetId);
    return current && current.recordedAt === attempted.recordedAt && current.planDigest === attempted.planDigest ? current : undefined;
}
function saveCurrentObservation(contexts, attempted, update) {
    const current = currentObservation(contexts, attempted);
    if (!current || (update.verifiedAt !== undefined && !hasVerificationPlan(current)))
        return false;
    contexts.put({ ...current, ...update });
    return true;
}
function isCurrentPlan(contexts, attempted) {
    const current = currentObservation(contexts, attempted);
    return current !== undefined && !current.published && hasVerificationPlan(current);
}
async function enqueueCurrentVerification(deps, context, body, verified, geneBefore) {
    if (!algo.isGenePublishEligible(await assetstore.aggregateLearningHistory(deps.store, context.geneId)))
        return 'not_publish_eligible';
    const current = await deps.store.get(context.geneAssetId);
    if (!current || geneDigest(current) !== geneBefore)
        return 'gene_changed';
    const isCurrent = () => isCurrentPlan(deps.contexts, context);
    if (!isCurrent())
        return 'verification_plan_changed';
    const at = deps.now().toISOString();
    return recordPublication(deps, context, at, await deps.enqueue(body, verified, context.planDigest, publishCommit(deps, context, at, isCurrent), context.geneAssetId));
}
/** The mark is written in the same synchronous step as the send, so no later plan can find the Gene unpublished. */
function publishCommit(deps, context, at, isCurrent) {
    return (send) => deps.review.withExplicitApproval(context.geneAssetId, () => {
        if (!isCurrent())
            return 'verification_plan_changed';
        if (deps.publishMode?.() === 'manual')
            return 'publish_policy_manual';
        if (deps.hasPendingReuseHold?.(context.geneAssetId))
            return 'reuse_quarantine_pending';
        if (!send())
            return 'not_stored';
        saveCurrentObservation(deps.contexts, context, { published: { at, envelopeId: '', assetIds: [] } });
        return 'stored';
    }) ?? 'review_not_approved';
}
function recordPublication(deps, context, at, publication) {
    if (!publication.queued)
        return publication.reason ?? 'publish_blocked';
    const latest = deps.contexts.get(context.geneAssetId);
    if (latest) {
        deps.contexts.put({ ...latest, published: { at, envelopeId: publication.envelopeId ?? '', assetIds: publication.assetIds ?? [] } });
    }
    return 'published';
}
/** Already in the mailbox under the same bundle means an earlier offer of this draft is still on its way. */
async function offerDraftCandidate(deps, context) {
    const blocked = verificationBlockReason(deps, context.geneAssetId);
    if (blocked)
        return blocked;
    const at = deps.now().toISOString();
    const isCurrent = () => { const current = currentObservation(deps.contexts, context); return current !== undefined && !current.published; };
    const publication = await deps.submitCandidate(context.geneAssetId, context.draftCapsuleAssetId, publishCommit(deps, context, at, isCurrent));
    return publication.reason === 'not_stored' ? 'already_queued' : recordPublication(deps, context, at, publication);
}
function verificationBlockReason(deps, assetId) {
    if (deps.hasPendingReuseHold?.(assetId))
        return 'reuse_quarantine_pending';
    if (!deps.review.isExplicitlyApproved(assetId))
        return 'review_not_approved';
    return undefined;
}
function candidateOf(deps, context) {
    const { draftCapsuleAssetId } = context;
    return draftCapsuleAssetId !== undefined && deps.submitCandidate ? { ...context, draftCapsuleAssetId } : undefined;
}
/** A rerun that cannot run is no evidence against the draft, so its observed pass still goes out; a rerun that fails is. */
async function curateOne(deps, context, gene) {
    const candidate = candidateOf(deps, context);
    if (!hasVerificationPlan(context) || !deps.verifierForRoot) {
        return candidate ? offerDraftCandidate(deps, candidate) : 'verification_plan_unavailable';
    }
    const result = await rerunAndPublish(deps, context, gene, deps.verifierForRoot);
    return candidate && RERUN_UNAVAILABLE.has(result) ? offerDraftCandidate(deps, candidate) : result;
}
async function rerunAndPublish(deps, context, gene, verifierForRoot) {
    const history = await assetstore.aggregateLearningHistory(deps.store, context.geneId);
    const beforeVerification = verificationBlockReason(deps, context.geneAssetId);
    if (beforeVerification)
        return beforeVerification;
    if (context.failedAtVerification !== undefined && history.failed !== context.failedAtVerification)
        return 'new_failures';
    const before = geneDigest(gene);
    const checks = Object.freeze(context.checks.map((check) => Object.freeze({ ...check })));
    const validation = Object.freeze(checks.map(({ command }) => command));
    const body = { ...context.distillInput, validation, publish: true, persist: true };
    // The Linux verifier mounts scratch over /tmp before entering the checkout.
    const scratch = deps.scratchDir ?? (process.platform === 'linux' ? '/var/tmp' : tmpdir());
    const verified = await withValidationCopy(context, scratch, (root) => deps.verify(body, verifierForRoot(root, { checks, dependencySourceRoot: context.root }), context.planDigest));
    if (typeof verified === 'string')
        return verified;
    if (!verified)
        return 'verification_failed';
    if (!isCurrentPlan(deps.contexts, context))
        return 'verification_plan_changed';
    const afterVerification = verificationBlockReason(deps, context.geneAssetId);
    if (afterVerification)
        return afterVerification;
    await deps.store.put(verifiedCapsule(context, gene, verified.trace.length));
    if (!saveCurrentObservation(deps.contexts, context, {
        verifiedAt: deps.now().toISOString(), failedAtVerification: history.failed,
    }))
        return 'verification_plan_changed';
    return enqueueCurrentVerification(deps, context, body, verified, before);
}
function releaseLegacyAdmissionHolds(review, mayRelease) {
    return review.records()
        .filter((record) => record.state === 'quarantined' && record.by === undefined && record.reason === LEGACY_ADMISSION_HOLD
        && mayRelease(record.assetId) && review.approveIfCurrent(record, PROXY_ADMISSION, 'admitted by Proxy distillation'))
        .map((record) => record.assetId);
}
/**
 * One idle pass: resolve reuse holds, then release legacy admission holds and publish at most one verified Gene.
 * Every refusal leaves the Gene local and is retried on a later pass.
 */
export async function runCurationTick(deps) {
    const base = { promoted: [] };
    const held = new Set();
    const persisted = [];
    let summaryComplete = true;
    const markSummaryIncomplete = () => {
        summaryComplete = false;
        base.quarantineIncomplete = true;
    };
    const markQuarantineIncomplete = (assetId) => {
        held.add(assetId);
        base.quarantineIncomplete = true;
    };
    try {
        base.quarantined = await algo.autoQuarantineNegativeGenes(deps.store, deps.review, await deps.readReuseSummary(), {
            allowRemoteSha256: true,
            skipAlreadyWithheld: true,
            ...(deps.hasSuccessfulReuse ? { hasSuccessfulReuse: deps.hasSuccessfulReuse } : {}),
            ...(deps.supersededAuditReason ? { supersededAuditReason: deps.supersededAuditReason } : {}),
            ...(deps.commitReuseQuarantine ? { commitReuseQuarantine: deps.commitReuseQuarantine } : {}),
            ...(deps.onSuccessfulReuse ? { onSuccessfulReuse: deps.onSuccessfulReuse } : {}),
            ...(deps.onQuarantineSettled ? { onQuarantineSettled: deps.onQuarantineSettled } : {}),
            onUnresolvedCandidate: markSummaryIncomplete,
            onCandidate: (assetId) => { held.add(assetId); },
            onQuarantineFailed: (assetId, attempt) => {
                markQuarantineIncomplete(assetId);
                if (attempt)
                    deps.onQuarantineFailed?.(assetId, attempt);
            },
            onQuarantineObservationFailed: (assetId) => {
                markQuarantineIncomplete(assetId);
                deps.onQuarantineObservationFailed?.(assetId);
            },
            onQuarantined: (assetId) => {
                persisted.push(assetId);
                deps.onQuarantined?.(assetId);
            },
        });
    }
    catch {
        markSummaryIncomplete();
        if (persisted.length > 0)
            base.quarantined = persisted;
    }
    const mayCurate = (assetId) => !deps.hasPendingReuseHold?.(assetId) && !held.has(assetId)
        && (summaryComplete || deps.hasSuccessfulReuse?.(assetId) === true);
    const currentDeps = { ...deps, hasPendingReuseHold: (assetId) => !mayCurate(assetId) };
    base.promoted = releaseLegacyAdmissionHolds(deps.review, mayCurate);
    if (deps.publishMode?.() === 'manual')
        return base;
    const candidate = await pendingCandidate(currentDeps);
    if (!candidate)
        return base;
    const result = await curateOne(currentDeps, candidate.context, candidate.gene);
    saveCurrentObservation(deps.contexts, candidate.context, { lastAttempt: { at: deps.now().toISOString(), result } });
    return { ...base, attempted: { geneAssetId: candidate.context.geneAssetId, result } };
}
/** Why admitted genes are or are not leaving this machine, for /proxy/status and the plugin's status command. */
export function curationStatus(contexts, review, verifierAvailable, publishMode = 'auto', required) {
    const all = contexts.list();
    const latest = all.filter((context) => context.lastAttempt)
        .sort((a, b) => (b.lastAttempt.at).localeCompare(a.lastAttempt.at))[0];
    return {
        publish_policy: publishMode,
        ...(required ? { publish_policy_required: required } : {}),
        publish_verifier: verifierAvailable ? 'available' : 'unavailable',
        ...(verifierAvailable ? {} : { publish_verifier_reason: 'read_only_isolation_unavailable' }),
        awaiting_verification: all.filter((context) => awaitsVerification(context) && review.get(context.geneAssetId)?.state === 'approved').length,
        published: all.filter((context) => context.published).length,
        ...(latest ? { last_attempt: { gene_asset_id: latest.geneAssetId, result: latest.lastAttempt.result, at: latest.lastAttempt.at } } : {}),
    };
}