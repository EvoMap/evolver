import { isExecutionEligible } from '../reference/guard.js';
import { normalizeProofOfWork, parseProofOfWork } from '../schema/proofOfWork.js';
import { proofIndicatesOutput } from '../algo/solidify.js';
import { isDistillationSessionCapsule, isHostObservedCapsule } from '../algo/hostObservedEvidence.js';
/** 扫该 gene 关联的 Capsule, 派生学习视图(只读, 不落库). */
export async function aggregateLearningHistory(provider, geneId, recentN = 10, opts = {}) {
    const capsules = await readLearningHistoryCapsules(provider, geneId);
    return opts.excludeDistillationSession
        ? summarizeReuseLearningHistory(geneId, capsules, recentN)
        : summarizeLearningHistory(geneId, capsules, recentN);
}
/** One read shared by callers that need multiple views of a Gene's evidence. */
export async function readLearningHistoryCapsules(provider, geneId) {
    return (await provider.search({ kind: 'Capsule', gene: geneId, limit: 10_000 }))
        .filter((item) => isExecutionEligible(item, provider.referenceScope));
}
/** Reuse evidence excludes the original distillation session outcome. */
export function summarizeReuseLearningHistory(geneId, eligibleCapsules, recentN = 10) {
    return summarizeLearningHistory(geneId, eligibleCapsules.filter((item) => !isDistillationSessionCapsule(item)), recentN);
}
/** The same view over Capsules the caller already selected for this gene and checked for execution eligibility. */
export function summarizeLearningHistory(geneId, caps, recentN = 10) {
    let success = 0, failed = 0, inert = 0, observed = 0, pending = 0, scoreSum = 0;
    for (const c of caps) {
        const outcome = c.outcome;
        if (outcome?.status === 'failed') {
            if (c.resolution_status === 'pending') {
                pending += 1;
                continue;
            }
            failed += 1;
        }
        else if (outcome?.status === 'success') {
            // #195: a success that produced no measurable value (no ProofOfWork output — the same `producedValue`
            // signal solidify uses to mark it `suppressed_observationally`) is INERT, not a real success. Counting it
            // would inflate successRate for a gene that only ever does nothing. Inert is neutral, not a failure: it is
            // excluded from BOTH sides of successRate, so it neither builds nor erodes confidence.
            const proof = normalizeProofOfWork(c.proof_of_work);
            if (proofIndicatesOutput(proof))
                success += 1;
            else
                inert += 1;
            if (isHostObservedCapsule(c))
                observed += 1;
        }
        if (typeof outcome?.score === 'number')
            scoreSum += outcome.score;
    }
    const total = caps.length - pending;
    const decisive = success + failed; // inert excluded from the success-rate denominator (neutral)
    return {
        geneId, total, success, failed, inert, observed,
        successRate: decisive > 0 ? success / decisive : 0,
        avgScore: total > 0 ? scoreSum / total : 0,
        recentCapsuleIds: caps.slice(-recentN).map((c) => c.asset_id),
    };
}
/** M3-5: 校验 agent 提交的 proof_of_work(zod). 返回规范化值或抛. */
export function validateProofOfWork(input) {
    return parseProofOfWork(normalizeProofOfWork(input) ?? input);
}