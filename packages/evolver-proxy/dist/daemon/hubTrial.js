import { join } from 'node:path';
import { BoundedJsonl } from './distillMeasures.js';
import { TRIAL_NOTICE } from './localRecall.js';
const MAX_ALLOCATIONS = 5_000;
// The Hub matches a reuse report to an injection of the last day only.
const ALLOCATION_TTL_MS = 24 * 3_600_000;
const HOST_MAX_CHARS = 64;
/** The injections the Hub's trials made into this node's turns, so each turn's reuse report names its allocation. */
export class HubTrialAllocations {
    log;
    constructor(assetStoreDir) {
        this.log = new BoundedJsonl(join(assetStoreDir, 'hub-trial-allocations.jsonl'), MAX_ALLOCATIONS);
    }
    injected(assetId, allocationId, at) {
        this.log.append({ asset_id: assetId, allocation_id: allocationId, at: at.toISOString() });
    }
    reported(assetId, allocationId, at) {
        this.log.append({ asset_id: assetId, allocation_id: allocationId, at: at.toISOString(), reported: true });
    }
    /** The latest injection of the asset no report has named yet, so turns that ran it side by side each close their own. */
    allocationOf(assetId, at) {
        const since = at.getTime() - ALLOCATION_TTL_MS;
        const recent = this.log.read().filter((entry) => entry.asset_id === assetId && Date.parse(entry.at) >= since);
        const reported = new Set(recent.filter((entry) => entry.reported).map((entry) => entry.allocation_id));
        return recent.filter((entry) => !entry.reported && !reported.has(entry.allocation_id)).at(-1)?.allocation_id;
    }
}
/** The environment class of a turn on this machine; the host is the agent product, when the caller named one. */
export function runtimeEnvClass(host) {
    return {
        ...(host && host.length <= HOST_MAX_CHARS ? { host } : {}),
        platform: process.platform,
        arch: process.arch,
        node_major: Number(process.versions.node.split('.')[0]),
    };
}
const onTrial = (gene) => ({
    ...gene,
    ...(typeof gene['summary'] === 'string' ? { summary: `${TRIAL_NOTICE}${gene['summary']}` } : {}),
    recall: { source: 'hub', trial: true },
});
/** The Hub appends its trial Gene beyond what the caller asked for, so it is labelled like a local trial draft and kept apart from the limit. */
export function hubTrialDelivery(page) {
    const trial = page.trial;
    if (trial?.arm === 'holdout')
        return { assets: page.assets, withheld: { asset_id: trial.assetId, withheld_id: trial.withheldId } };
    const gene = trial ? page.assets.find((asset) => asset.asset_id === trial.assetId) : undefined;
    if (!trial || !gene)
        return { assets: page.assets };
    return { assets: page.assets.filter((asset) => asset !== gene), injected: { asset: onTrial(gene), allocationId: trial.allocationId } };
}
/**
 * The turn's own report of a Gene a Hub trial injected names that allocation and the environment it ran in; a
 * correction or retention follow-up never closes an allocation, so it goes as it came.
 */
export function withTrialAllocation(report, allocationId, host) {
    const stage = report.evidence?.['stage'];
    if (!allocationId || (stage !== undefined && stage !== 'immediate'))
        return report;
    return {
        ...report,
        allocationId,
        ...(report.evidence ? { evidence: { ...report.evidence, env: report.evidence['env'] ?? runtimeEnvClass(host) } } : {}),
    };
}