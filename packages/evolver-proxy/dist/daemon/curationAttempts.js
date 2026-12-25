import { algo } from '@evomap/evolver-core';
import { isVerificationFailure } from './verificationFailure.js';
export const HUB_REJECTED = 'hub_rejected';
const TERMINAL_RESULTS = new Set(['not_reproducible', 'new_failures', 'verification_plan_unavailable', 'already_queued', HUB_REJECTED]);
// Outcomes that say something outside the plan is holding it (a shutdown, the node's policy, a reuse hold, a review),
// so they wait for that hold to lift instead of counting against the plan. Every other pass that did not publish
// counts, whatever its reason: no plan is rerun forever.
const HELD_RESULTS = new Set(['publish_policy_manual', 'reuse_quarantine_pending', 'review_not_approved', 'hub_auth_failed', 'publish_binding_aborted']);
// A plan reruns the same checks on the same recorded tree, so most failures repeat. The publish queue gives a plan two
// tries and then moves on, so one bad plan never holds the Genes behind it; the failed queue gives it two more, on a
// longer budget, where a slow suite or a dependency installed later can still clear, and then curation gives up.
export const PUBLISH_QUEUE_ATTEMPTS = 2;
export const FAILED_QUEUE_ATTEMPTS = 2;
export const MAX_FAILED_ATTEMPTS = PUBLISH_QUEUE_ATTEMPTS + FAILED_QUEUE_ATTEMPTS;
const failedAttemptsOf = (context) => context.lastAttempt?.failedAttempts ?? 0;
const exhausted = (context) => failedAttemptsOf(context) >= MAX_FAILED_ATTEMPTS;
export const awaitsVerification = (context) => !context.published && !TERMINAL_RESULTS.has(context.lastAttempt?.result ?? '') && !exhausted(context);
export const queueOf = (context) => failedAttemptsOf(context) < PUBLISH_QUEUE_ATTEMPTS ? 'publish' : 'failed';
export const awaitsQueue = (context, queue) => awaitsVerification(context) && queueOf(context) === queue;
/** Whether a pass counts toward giving up: anything but a publication, a terminal result or a hold (see HELD_RESULTS). */
export function attemptOf(context, outcome, now) {
    const failure = isVerificationFailure(outcome) ? outcome : undefined;
    const result = failure ? 'verification_failed' : outcome;
    const previous = context.lastAttempt?.failedAttempts ?? 0;
    const held = failure?.reason === 'aborted' || HELD_RESULTS.has(result) || TERMINAL_RESULTS.has(result) || result === 'published';
    const failedAttempts = held ? previous : previous + 1;
    return { at: now.toISOString(), result, ...(failure ? { failure } : {}), ...(failedAttempts > 0 ? { failedAttempts } : {}) };
}
function lastAttemptStatus(geneAssetId, attempt) {
    const { at, result, failure, failedAttempts } = attempt;
    return { gene_asset_id: geneAssetId, result, at, ...(failure ? { failure } : {}), ...(failedAttempts ? { failed_attempts: failedAttempts } : {}) };
}
/** Why admitted genes are or are not leaving this machine, for /proxy/status and the plugin's status command. */
export function curationStatus(contexts, review, verifierAvailable, publishMode = 'auto', required, passErrors = {}) {
    const all = contexts.list();
    const latest = all.filter((context) => context.lastAttempt)
        .sort((a, b) => (b.lastAttempt.at).localeCompare(a.lastAttempt.at))[0];
    return {
        publish_policy: publishMode,
        ...(required ? { publish_policy_required: required } : {}),
        publish_verifier: verifierAvailable ? 'available' : 'unavailable',
        ...(verifierAvailable ? {} : { publish_verifier_reason: 'read_only_isolation_unavailable' }),
        awaiting_verification: all.filter((context) => awaitsVerification(context) && review.get(context.geneAssetId)?.state === 'approved').length,
        failed_queue: all.filter((context) => awaitsQueue(context, 'failed') && review.get(context.geneAssetId)?.state === 'approved').length,
        published: all.filter((context) => context.published).length,
        gave_up_after_failures: all.filter((context) => !context.published && exhausted(context)).length,
        rejected_by_hub: all.filter((context) => !context.published && context.lastAttempt?.result === HUB_REJECTED).length,
        ...(latest ? { last_attempt: lastAttemptStatus(latest.geneAssetId, latest.lastAttempt) } : {}),
        ...(passErrors.publish ? { publish_pass_error: { ...passErrors.publish } } : {}),
        ...(passErrors.failed ? { failed_queue_pass_error: { ...passErrors.failed } } : {}),
    };
}
/** The Genes the publish pass would quarantine from this summary: the same margin, so the failed queue never waits on one it will not. */
export function quarantinableGenes(summary) {
    return new Set(summary.perGene.filter((gene) => algo.quarantineMeetsMargin({
        success: gene.success, negative: gene.negative, stale: gene.byOutcome.stale, unsafe: gene.byOutcome.unsafe,
    })).map((gene) => gene.assetId));
}