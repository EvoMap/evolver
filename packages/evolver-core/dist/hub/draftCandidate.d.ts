import { type AssetRecord } from '../assetstore/provider.js';
export interface DraftPair {
    gene: AssetRecord;
    capsule: AssetRecord;
}
/** A stored draft's Gene and Capsule, content-addressed as submitted; its EvolutionEvent, if sent, is dropped with its claim. */
export declare function draftPairOf(assets: unknown): DraftPair;
/**
 * A Capsule that carries the draft's method and, at most, the one check a host hook saw pass last. It claims
 * no run of its own and is never eligible to broadcast, so it needs no host publish binding; the Hub's trial
 * decides what it is worth.
 */
export declare function candidateCapsuleOf({ gene, capsule: draft }: DraftPair): AssetRecord;
/** Whether a host hook observed the draft's whole trace and its last check passed. */
export declare function hasObservedPass(draft: AssetRecord): boolean;