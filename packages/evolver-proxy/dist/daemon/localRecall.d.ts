import { assetstore } from '@evomap/evolver-core';
export type ReuseTallies = (options?: {
    signal?: AbortSignal;
    deadlineAt?: number;
}) => ReadonlyMap<string, assetstore.ReuseTally> | Promise<ReadonlyMap<string, assetstore.ReuseTally>>;
export declare const LOCAL_RECALL_TIMEOUT_MS = 1500;
export declare const LOCAL_RECALL_STALE_MS = 30000;
export declare const MAX_OUTSTANDING_LOCAL_READS = 2;
export interface LocalRecallDiagnostics {
    considered: number;
    injected: number;
    refusal?: assetstore.LocalRecallRefusal;
    closest?: {
        asset_id: string;
        relevance: number;
        prompt_similarity: number;
        signal_hits: string[];
    };
    error?: string;
    /** The store held more records of a kind than one recall reads; the rest were not considered. */
    truncated?: boolean;
    /** A trial draft this recall would have returned, held back so the turn can serve as its control. */
    trial_withheld?: {
        asset_id: string;
        withheld_id?: string;
    };
}
export interface LocalRecallOutcome {
    assets: assetstore.AssetRecord[];
    /** Exact server-created response objects mapped to the raw records their eligibility binds. */
    rawAssets?: ReadonlyMap<assetstore.AssetRecord, assetstore.AssetRecord>;
    diagnostics: LocalRecallDiagnostics;
}
interface LocalRecallRead {
    finish: (eligibility: assetstore.GeneContextEligibility, reuse: ReadonlyMap<string, assetstore.ReuseTally>, limit?: number) => LocalRecallOutcome;
}
/** Per-asset reuse counts the hosts recorded in root_events, active log and rotated archive alike, re-read only
 *  when that history changed. */
export declare function rootEventReuseTallies(path?: string): ReuseTallies;
export declare const TRIAL_NOTICE = "[On trial, not yet verified] ";
/** Local Genes that match this prompt, with any eligible project notes. */
export declare function recallFromLocalStore(store: assetstore.AssetStoreProvider, text: string, projectDir: unknown, onWithheld?: (assetId: string) => string | undefined): Promise<LocalRecallRead>;
export {};