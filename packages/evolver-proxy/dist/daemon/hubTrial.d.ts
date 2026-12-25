import { type assetstore, type hub as hubNs } from '@evomap/evolver-core';
interface HubAllocation {
    asset_id: string;
    allocation_id: string;
    at: string;
    owner?: string;
    reported?: true;
    released?: true;
}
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
    private readonly path;
    private corrupt;
    constructor(assetStoreDir: string);
    get diagnostic(): {
        code: string;
        path: string;
    } | undefined;
    private locked;
    injected(assetId: string, allocationId: string, at: Date): boolean;
    /** Reserve before I/O. Only a caller-supplied key identifies a retry: a task id can name a whole MCP session. */
    claim(report: hubNs.ReuseResultReport, at: Date): HubAllocation | undefined;
    settle(claim: HubAllocation, receipt: hubNs.ReuseResultReceipt, at: Date): void;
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
export {};