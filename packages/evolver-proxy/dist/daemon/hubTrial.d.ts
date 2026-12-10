import type { assetstore, hub as hubNs } from '@evomap/evolver-core';
/** A recall page with the Hub's trial Gene apart from the ordinary results. */
export interface HubTrialDelivery {
    assets: assetstore.AssetRecord[];
    injected?: {
        asset: assetstore.AssetRecord;
        allocationId: string;
    };
    withheld?: {
        asset_id: string;
        withheld_id: string;
    };
}
export declare const TRIAL_NOTICE = "[On trial, not yet verified] ";
/** The injections the Hub's trials made into this node's turns, so each turn's reuse report names its allocation. */
export declare class HubTrialAllocations {
    private readonly log;
    constructor(assetStoreDir: string);
    injected(assetId: string, allocationId: string, at: Date): void;
    reported(assetId: string, allocationId: string, at: Date): void;
    /** The latest injection of the asset no report has named yet, so turns that ran it side by side each close their own. */
    allocationOf(assetId: string, at: Date): string | undefined;
}
/** The environment class of a turn on this machine; the host is the agent product, when the caller named one. */
export declare function runtimeEnvClass(host?: string): hubNs.RuntimeEnvClass;
/** The Hub appends its trial Gene beyond what the caller asked for, so it is labelled as on trial and kept apart from the limit. */
export declare function hubTrialDelivery(page: {
    assets: assetstore.AssetRecord[];
    trial?: hubNs.FetchTrial;
}): HubTrialDelivery;
/**
 * The turn's own report of a Gene a Hub trial injected names that allocation and the environment it ran in; a
 * correction or retention follow-up never closes an allocation, so it goes as it came.
 */
export declare function withTrialAllocation(report: hubNs.ReuseResultReport, allocationId: string | undefined, host?: string): hubNs.ReuseResultReport;