import { isVerificationFailure } from './verificationFailure.js';
const TERMINAL_RESULTS = new Set(['not_reproducible', 'new_failures', 'verification_plan_unavailable', 'already_queued']);
// A plan reruns the same checks on the same recorded tree, so most failures repeat; a few retries still let a timeout
// under load or a dependency installed later clear, without rerunning a whole suite every pass forever.
export const MAX_FAILED_ATTEMPTS = 3;
const FAILED_RESULTS = new Set(['verification_failed', 'curation_error']);
const exhausted = (context) => (context.lastAttempt?.failedAttempts ?? 0) >= MAX_FAILED_ATTEMPTS;
export const awaitsVerification = (context) => !context.published && !TERMINAL_RESULTS.has(context.lastAttempt?.result ?? '') && !exhausted(context);
/** A shutdown that cuts a rerun short says nothing about the plan, so only real failures count toward giving up. */
export function attemptOf(context, outcome, now) {
    const failure = isVerificationFailure(outcome) ? outcome : undefined;
    const result = failure ? 'verification_failed' : outcome;
    const previous = context.lastAttempt?.failedAttempts ?? 0;
    const failedAttempts = FAILED_RESULTS.has(result) && failure?.reason !== 'aborted' ? previous + 1 : previous;
    return { at: now.toISOString(), result, ...(failure ? { failure } : {}), ...(failedAttempts > 0 ? { failedAttempts } : {}) };
}
function lastAttemptStatus(geneAssetId, attempt) {
    const { at, result, failure, failedAttempts } = attempt;
    return { gene_asset_id: geneAssetId, result, at, ...(failure ? { failure } : {}), ...(failedAttempts ? { failed_attempts: failedAttempts } : {}) };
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
        gave_up_after_failures: all.filter((context) => !context.published && exhausted(context)).length,
        ...(latest ? { last_attempt: lastAttemptStatus(latest.geneAssetId, latest.lastAttempt) } : {}),
    };
}