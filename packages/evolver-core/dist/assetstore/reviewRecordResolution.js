export const EXPERIENCE_PAUSED = 'experience:paused';
const EXPERIENCE_OPERATION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function isExperiencePause(record) {
    return record.state === 'rejected' && record.reason === EXPERIENCE_PAUSED
        && record.by === 'local-experience-user' && EXPERIENCE_OPERATION_ID.test(record.operationId ?? '');
}
const isHumanDecision = (state) => state === 'approved' || state === 'rejected';
export const isReusePruneQuarantine = (rec) => rec.state === 'quarantined' && typeof rec.reason === 'string' && rec.reason.startsWith('reuse-prune:');
export const isDraftQuarantine = (rec) => rec.state === 'quarantined' && rec.by === undefined && !isReusePruneQuarantine(rec);
const FORGIVEN_REUSE_PRUNE = new WeakMap();
/** Return the prior `reuse-prune:` reason forgiven when an asset transitioned from `quarantined` to `approved`. */
export function forgivenReusePruneReason(record) {
    if (!record || typeof record !== 'object')
        return undefined;
    const tracked = FORGIVEN_REUSE_PRUNE.get(record);
    if (tracked)
        return tracked;
    const match = typeof record.reason === 'string' ? /\[forgiven (reuse-prune:[^\]]+)\]/.exec(record.reason) : null;
    return match?.[1];
}
/** Which record wins for an asset_id: a human decision beats an auto-distill quarantine; post-approval reuse-prune can quarantine an approved asset; otherwise later wins. */
export function resolveReviewRecord(existing, next) {
    if (!existing)
        return next;
    if (next.state === 'approved') {
        const priorPrune = isReusePruneQuarantine(existing) ? existing.reason : forgivenReusePruneReason(existing);
        if (priorPrune)
            FORGIVEN_REUSE_PRUNE.set(next, priorPrune);
        return next;
    }
    if (next.state === 'rejected')
        return next;
    if (isReusePruneQuarantine(next) && existing.state !== 'rejected') {
        return existing.state === 'approved' && forgivenReusePruneReason(existing) === next.reason ? existing : next;
    }
    return isHumanDecision(existing.state) ? existing : next;
}