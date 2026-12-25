import { tmpdir } from 'node:os';
import { algo, assetstore, ops, wire } from '@evomap/evolver-core';
import { PROXY_ADMISSION, recordUncuratedAdmissions } from './curationAdmissions.js';
import { reconcilePublications } from './curationReceipts.js';
import { withValidationCopy } from './curationGit.js';
import { hasVerificationPlan } from './observedEvidence.js';
import { attemptOf, awaitsQueue, quarantinableGenes } from './curationAttempts.js';
import { isVerificationFailure } from './verificationFailure.js';
export const CURATION_INTERVAL_MS = 10 * 60_000;
export const CURATION_IDLE_MS = 2 * 60_000;
// Host relays reach the Proxy every minute or two; checking only at each interval boundary would almost always land
// inside their activity, so the quiet window is polled for and a run still starts at most once per interval.
export const CURATION_POLL_MS = 30_000;
// The failed queue holds plans that already failed twice; rerunning them more often than this buys nothing.
export const FAILED_QUEUE_INTERVAL_MS = 30 * 60_000;
// Per-check budgets. The publish queue keeps the line moving, so a slow plan fails fast and steps aside; the failed
// queue runs while the Proxy is idle and nothing waits on it, so a whole JavaScript suite gets minutes there.
const CHECK_TIMEOUT_MS = { publish: 2 * 60_000, failed: 10 * 60_000 };
const CURATION_SETUP_ALLOWANCE_MS = 60_000;
// Proxies before admission approved its distillations wrote this hold; it is released like a fresh admission.
const LEGACY_ADMISSION_HOLD = 'host-observed distillation — on trial until promoted';
function geneDigest(gene) {
    return wire.canonicalize(gene);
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
async function storeVerifiedCapsule(store, context, gene, calls) {
    const capsule = verifiedCapsule(context, gene, calls);
    await store.put(capsule);
    return capsule.asset_id;
}
const RERUN_UNAVAILABLE = new Set(['not_reproducible', 'git_setup_failed']);
function curationAction(deps, context) {
    if (deps.verifierForRoot && hasVerificationPlan(context))
        return 'run';
    if (context.draftCapsuleAssetId !== undefined)
        return deps.submitCandidate ? 'run' : 'wait';
    return deps.verifierForRoot ? 'retire' : 'wait';
}
// The Gene lookup yields. A replacement plan, a new draft or a hold may have arrived in the meantime.
function retireOldObservation(deps, context, queue) {
    const current = currentObservation(deps.contexts, context);
    if (!current || !awaitsQueue(current, queue) || curationAction(deps, current) !== 'retire')
        return;
    if (deps.publishMode?.() === 'manual' || verificationBlockReason(deps, current.geneAssetId))
        return;
    deps.contexts.put({ ...current, lastAttempt: attemptOf(current, 'verification_plan_unavailable', deps.now()) });
}
async function pendingCandidate(deps, queue) {
    const waiting = deps.contexts.list()
        .filter((context) => awaitsQueue(context, queue))
        .sort((a, b) => (a.lastAttempt?.at ?? '').localeCompare(b.lastAttempt?.at ?? ''));
    // Bound cleanup to one old observation per pass without consuming the queue's actual verification slot.
    let checkedOld = false;
    for (const context of waiting) {
        const action = curationAction(deps, context);
        if (action === 'wait' || (action === 'retire' && checkedOld))
            continue;
        if (deps.hasPendingReuseHold?.(context.geneAssetId))
            continue;
        if (deps.review.get(context.geneAssetId)?.state !== 'approved')
            continue;
        const gene = await deps.store.get(context.geneAssetId);
        if (gene?.type !== 'Gene')
            continue;
        if (action === 'run')
            return { context, gene };
        retireOldObservation(deps, context, queue);
        checkedOld = true;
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
async function curateOne(deps, context, gene, queue) {
    const candidate = candidateOf(deps, context);
    if (!hasVerificationPlan(context) || !deps.verifierForRoot) {
        return candidate ? offerDraftCandidate(deps, candidate) : 'verification_plan_unavailable';
    }
    const result = await rerunAndPublish(deps, context, gene, deps.verifierForRoot, CHECK_TIMEOUT_MS[queue]);
    return candidate && typeof result === 'string' && RERUN_UNAVAILABLE.has(result) ? offerDraftCandidate(deps, candidate) : result;
}
async function rerunAndPublish(deps, context, gene, verifierForRoot, checkTimeoutMs) {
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
    const plan = { checks, dependencySourceRoot: context.root, checkTimeoutMs };
    const timeoutMs = checks.length * checkTimeoutMs + CURATION_SETUP_ALLOWANCE_MS;
    const verified = await withValidationCopy(context, scratch, (root) => deps.verify(body, verifierForRoot(root, plan), context.planDigest, timeoutMs));
    if (typeof verified === 'string' || isVerificationFailure(verified))
        return verified;
    if (!isCurrentPlan(deps.contexts, context))
        return 'verification_plan_changed';
    const afterVerification = verificationBlockReason(deps, context.geneAssetId);
    if (afterVerification)
        return afterVerification;
    const verifiedCapsuleAssetId = context.verifiedCapsuleAssetId ?? await storeVerifiedCapsule(deps.store, context, gene, verified.trace.length);
    if (!saveCurrentObservation(deps.contexts, context, {
        verifiedAt: deps.now().toISOString(), failedAtVerification: history.failed, verifiedCapsuleAssetId,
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
    catch (error) {
        markSummaryIncomplete();
        base.quarantineIncompleteCause = error instanceof Error ? error.message : String(error);
        if (persisted.length > 0)
            base.quarantined = persisted;
    }
    const mayCurate = (assetId) => !deps.hasPendingReuseHold?.(assetId) && !held.has(assetId)
        && (summaryComplete || deps.hasSuccessfulReuse?.(assetId) === true);
    const currentDeps = { ...deps, hasPendingReuseHold: (assetId) => !mayCurate(assetId) };
    base.promoted = releaseLegacyAdmissionHolds(deps.review, mayCurate);
    await recordUncuratedAdmissions(deps.store, deps.review, deps.contexts, deps.now());
    if (deps.deliveryStateOf)
        reconcilePublications(deps.contexts, deps.deliveryStateOf, deps.now());
    if (deps.publishMode?.() === 'manual')
        return base;
    return { ...base, ...await attemptNext(currentDeps, 'publish') };
}
// The queue runs oldest attempt first, so a pass that throws must still record its attempt or it is picked again forever.
async function attemptNext(deps, queue) {
    const candidate = await pendingCandidate(deps, queue);
    if (!candidate)
        return {};
    let attempt = attemptOf(candidate.context, 'curation_error', deps.now());
    try {
        attempt = attemptOf(candidate.context, await curateOne(deps, candidate.context, candidate.gene, queue), deps.now());
    }
    finally {
        saveCurrentObservation(deps.contexts, candidate.context, { lastAttempt: attempt });
    }
    return { attempted: { geneAssetId: candidate.context.geneAssetId, result: attempt.result } };
}
/**
 * One idle pass of the failed queue: rerun one Gene the publish queue moved aside, on the longer budget. It runs on its
 * own schedule so a slow suite never holds the publish queue. The reuse quarantine stays the publish pass's job; a Gene
 * the latest reuse summary would quarantine waits for that pass. A summary that cannot be read throws, so the caller
 * records why the pass ran nothing.
 */
export async function runFailedQueueTick(deps) {
    if (deps.publishMode?.() === 'manual')
        return {};
    const quarantinable = quarantinableGenes(await deps.readReuseSummary());
    const held = (assetId) => deps.hasPendingReuseHold?.(assetId) === true
        || (quarantinable.has(assetId) && deps.hasSuccessfulReuse?.(assetId) !== true);
    return attemptNext({ ...deps, hasPendingReuseHold: held }, 'failed');
}