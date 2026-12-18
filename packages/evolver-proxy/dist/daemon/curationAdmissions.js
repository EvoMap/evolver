import { assetstore, hub } from '@evomap/evolver-core';
import { draftCandidateContextOf, isCuratableDraft } from './observedEvidence.js';
export const PROXY_ADMISSION = 'proxy-admission';
function latestDraftByGeneId(capsules) {
    return new Map(capsules.map((capsule) => [String(capsule['gene']), capsule]));
}
function closedContextOf(gene, now) {
    return {
        geneAssetId: gene.asset_id, geneId: String(gene['id'] ?? gene.asset_id), root: '', head: '', commands: [], checks: [],
        distillInput: {}, recordedAt: now.toISOString(), lastAttempt: { at: now.toISOString(), result: 'verification_plan_unavailable' },
    };
}
// Admission only records a Gene for curation when it is distilled, so a Gene approved any other way (a legacy hold
// released by curation, a Proxy that stopped between the two writes) would never be curated or counted. Each pass rebuilds
// the record from the stored draft, or closes it when no draft can be curated so it is not looked up again.
export async function recordUncuratedAdmissions(store, review, contexts, now) {
    const uncurated = review.records()
        .filter((record) => record.state === 'approved' && record.by === PROXY_ADMISSION && !contexts.get(record.assetId));
    if (uncurated.length === 0)
        return;
    const genes = (await Promise.all(uncurated.map((record) => store.get(record.assetId))))
        .filter((gene) => gene?.type === 'Gene' && !hub.isProjectBoundGene(gene));
    if (genes.length === 0)
        return;
    const drafts = latestDraftByGeneId(await store.list('Capsule', Number.MAX_SAFE_INTEGER));
    for (const gene of genes) {
        if (contexts.get(gene.asset_id))
            continue;
        const draft = drafts.get(String(gene['id']));
        contexts.put(draft && isCuratableDraft(draft) ? draftCandidateContextOf(gene, draft, now) : closedContextOf(gene, now));
    }
}