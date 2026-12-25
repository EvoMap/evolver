import { HUB_REJECTED } from './curationAttempts.js';
const isDeadLettered = (state) => state?.dlq === true || state?.status === 'expired';
const isDelivered = (state) => state?.status === 'done' && !isDeadLettered(state);
function refusalOf(context, stateOf) {
    const envelopeId = context.published?.envelopeId;
    return envelopeId && isDeadLettered(stateOf(envelopeId)) ? envelopeId : undefined;
}
// Curation marks a Gene published when its envelope enters the mailbox, before the Hub answers. An envelope that ends
// dead-lettered never published it, so the mark is taken back. A dead letter can still be replayed (a credential that
// recovers, a late acceptance), so a refused publication whose envelope is later delivered gets its mark back.
export function reconcilePublications(contexts, stateOf, now) {
    for (const context of contexts.list()) {
        const refused = refusalOf(context, stateOf);
        if (refused) {
            contexts.retractPublication(context.geneAssetId, refused, { at: now.toISOString(), result: HUB_REJECTED });
            continue;
        }
        const restored = context.refusedPublication;
        if (!context.published && restored && isDelivered(stateOf(restored.envelopeId))) {
            const { refusedPublication: _delivered, ...rest } = context;
            contexts.put({ ...rest, published: restored, lastAttempt: { at: now.toISOString(), result: 'published' } });
        }
    }
}