import { type AssetRecord } from '../assetstore/provider.js';
export interface DraftPair {
    gene: AssetRecord;
    capsule: AssetRecord;
}
/** A stored draft's Gene and Capsule, content-addressed as submitted; its EvolutionEvent, if sent, is dropped with its claim. */
export declare function draftPairOf(assets: unknown): DraftPair;
/**
 * A Capsule that carries the draft's method without any of its claims: no trace, no outcome, no broadcast
 * eligibility. Only the Hub's trial can turn it into evidence, so it needs no host publish binding.
 */
export declare function candidateCapsuleOf({ gene, capsule: draft }: DraftPair): AssetRecord;