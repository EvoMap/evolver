import { assetstore, events, hub, ops } from '@evomap/evolver-core';
const MAX_LOCAL_RECALL_RECORDS = 20_000;
// Passing the local strength gate is already the evidence; the floor keeps a local hit above the host's own
// similarity cut (0.3) and comparable with the Hub's scores, which the host ranks the merged candidates by.
const LOCAL_SIMILARITY_FLOOR = 0.5;
// Recall sits on the critical path of the host's step; a store this slow to read is left out of this turn.
export const LOCAL_RECALL_TIMEOUT_MS = 1_500;
// A read still running this long after it started is taken for hung; recall may then start a fresh one.
export const LOCAL_RECALL_STALE_MS = 30_000;
// Hung reads cannot be reclaimed; past this many still outstanding, recall waits for one to end instead of adding more.
export const MAX_OUTSTANDING_LOCAL_READS = 2;
/** Per-asset reuse counts the hosts recorded in root_events, active log and rotated archive alike, re-read only
 *  when that history changed. */
export function rootEventReuseTallies(path = events.rootEventsPath()) {
    let generation = 0;
    let cached;
    // Keep the last verified counts when history is unreadable; without a snapshot, negative evidence is unknown.
    return async (options = {}) => {
        const attempt = ++generation;
        const check = () => {
            options.signal?.throwIfAborted();
            if (options.deadlineAt !== undefined && (!Number.isFinite(options.deadlineAt) || Date.now() >= options.deadlineAt)) {
                throw new Error('local_recall_timeout');
            }
        };
        try {
            check();
            const version = await events.rootEventHistoryVersion(path);
            check();
            if (cached?.version === version) {
                cached.generation = Math.max(cached.generation, attempt);
                return cached.tallies;
            }
            const history = await events.readRootEventHistoryAsync(path, options);
            const summary = await ops.summarizeReuseOutcomesAsync(history, options);
            check();
            const tallies = new Map(summary.perGene.map((gene) => [gene.assetId, { success: gene.success, negative: gene.negative }]));
            if (!cached || attempt > cached.generation)
                cached = { generation: attempt, version, tallies };
            return tallies;
        }
        catch (error) {
            if (error instanceof events.AuditCleanupError)
                throw error;
            check();
            if (!cached)
                throw error;
            return cached.tallies;
        }
    };
}
function recalledAsset(hit) {
    // Only notes recall matched to this project leave the store; a record's own fields cannot carry any.
    const { project_notes: _unvouched, recall: _claimed, ...gene } = hit.gene;
    return {
        ...gene,
        similarity: LOCAL_SIMILARITY_FLOOR + (1 - LOCAL_SIMILARITY_FLOOR) * hit.relevance,
        ...(hit.projectNotes.length > 0 ? { project_notes: hit.projectNotes } : {}),
        recall: {
            source: 'local',
            relevance: hit.relevance,
            signal_hits: hit.signalHits,
            prompt_similarity: hit.promptSimilarity,
            project_match: hit.projectMatch,
            reuse: hit.reuse,
            merged_asset_ids: hit.mergedAssetIds,
        },
    };
}
function diagnosticsOf(result) {
    return {
        considered: result.considered,
        injected: result.hits.length,
        ...(result.refusal ? { refusal: result.refusal } : {}),
        ...(result.closest ? { closest: { asset_id: result.closest.assetId, relevance: result.closest.relevance,
                prompt_similarity: result.closest.promptSimilarity, signal_hits: result.closest.signalHits } } : {}),
    };
}
/** Local Genes that match this prompt, with any eligible project notes. */
export async function recallFromLocalStore(store, text, projectDir) {
    const [geneRead, capsuleRead] = await Promise.allSettled([
        Promise.resolve().then(() => store.list('Gene', MAX_LOCAL_RECALL_RECORDS + 1)),
        Promise.resolve().then(() => store.list('Capsule', MAX_LOCAL_RECALL_RECORDS + 1)),
    ]);
    if (geneRead.status === 'rejected' && capsuleRead.status === 'rejected') {
        const causes = [geneRead.reason, capsuleRead.reason];
        const cleanupFailures = causes.filter((cause) => cause instanceof events.AuditCleanupError && !cause.cleanupComplete);
        if (cleanupFailures.length > 0) {
            throw new events.AuditCleanupError({ status: 'failed', error: new AggregateError(causes, 'local_recall_reads_failed') }, new AggregateError(cleanupFailures, 'local_recall_cleanup_pending'), events.auditCleanupSequence(cleanupFailures.map((failure) => ({
                run: () => failure.retryCleanup(), retryFailedOperation: true,
            }))));
        }
    }
    if (geneRead.status === 'rejected')
        throw geneRead.reason;
    if (capsuleRead.status === 'rejected')
        throw capsuleRead.reason;
    const allGenes = geneRead.value;
    const allCapsules = capsuleRead.value;
    const truncated = allGenes.length > MAX_LOCAL_RECALL_RECORDS || allCapsules.length > MAX_LOCAL_RECALL_RECORDS;
    const genes = allGenes.slice(0, MAX_LOCAL_RECALL_RECORDS);
    const capsules = allCapsules.slice(0, MAX_LOCAL_RECALL_RECORDS);
    const contexts = typeof store.readLocalContextsV1 === 'function' && capsules.length > 0
        ? await store.readLocalContextsV1(capsules.map((capsule) => capsule.asset_id)) : [];
    const query = { text, projectFingerprint: await assetstore.projectFingerprint(projectDir) };
    return { finish: (eligibility, reuse, limit) => {
            // A truncated Gene window cannot prove that a logical id denotes a single version.
            const identities = allGenes.length > MAX_LOCAL_RECALL_RECORDS ? [] : genes;
            const witnessed = query.projectFingerprint && genes.some(hub.isProjectBoundGene)
                ? assetstore.projectWitnesses(identities, capsules, query.projectFingerprint, eligibility)
                : undefined;
            const inScope = genes.filter((gene) => !hub.isProjectBoundGene(gene) || witnessed?.has(gene.asset_id));
            const qualified = [...inScope, ...capsules].filter((asset) => assetstore.assetContextEligibilityReason(asset, eligibility) === undefined);
            const result = assetstore.recallLocalAssets(qualified, { ...query, limit }, reuse, contexts);
            const rawAssets = new Map(result.hits.map((hit) => [recalledAsset(hit), hit.gene]));
            return { assets: [...rawAssets.keys()], rawAssets, diagnostics: { ...diagnosticsOf(result), ...(truncated ? { truncated } : {}) } };
        } };
}