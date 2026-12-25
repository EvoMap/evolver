import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { util } from '@evomap/evolver-core';
import { BoundedJsonl } from './distillMeasures.js';
const validId = (id) => typeof id === 'string' && id.trim().length > 0;
// Treat invalid ownership as corruption: a falsy owner would otherwise turn a claim back into a free injection.
function isAllocation(value) {
    if (!value || typeof value !== 'object')
        return false;
    const row = value;
    if (!validId(row.asset_id) || !validId(row.allocation_id))
        return false;
    if (typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at)))
        return false;
    if (row.owner !== undefined && !validId(row.owner))
        return false;
    // Legacy reported rows predate owners. Only a live claim can be released.
    if (row.reported !== undefined && row.reported !== true)
        return false;
    if (row.released !== undefined)
        return row.released === true && !!row.owner && !row.reported;
    return true;
}
export const TRIAL_NOTICE = '[On trial, not yet verified] ';
const MAX_ALLOCATIONS = 5_000;
// The Hub matches a reuse report to an injection of the last day only.
const ALLOCATION_TTL_MS = 24 * 3_600_000;
const HOST_MAX_CHARS = 64;
/** The injections the Hub's trials made into this node's turns, so each turn's reuse report names its allocation. */
export class HubTrialAllocations {
    log;
    path;
    corrupt = false;
    constructor(assetStoreDir) {
        this.path = join(assetStoreDir, 'hub-trial-allocations.jsonl');
        this.log = new BoundedJsonl(this.path, MAX_ALLOCATIONS, { durable: true });
    }
    // Expose only the last validation result to local IPC. Polling status must not read or repair the journal.
    get diagnostic() {
        return this.corrupt ? { code: 'hub_trial_log_corrupt', path: this.path } : undefined;
    }
    // A torn log may hide an active claim. Leave it intact and omit only the trial association.
    locked(run) {
        const lockPath = `${this.path}.lock`;
        const owner = util.acquireLock(lockPath);
        let value;
        let result;
        try {
            const rows = this.log.read();
            this.corrupt = !rows.every(isAllocation);
            if (!this.corrupt)
                value = run(rows);
        }
        catch (error) {
            if (!(error instanceof SyntaxError))
                throw error;
            this.corrupt = true;
        }
        finally {
            result = util.releaseLock(lockPath, owner);
        }
        if (!result.released)
            throw new util.LockReleaseError(result.reason);
        return value;
    }
    injected(assetId, allocationId, at) {
        return this.locked(() => {
            this.log.append({ asset_id: assetId, allocation_id: allocationId, at: at.toISOString() });
            return true;
        }) === true;
    }
    /** Reserve before I/O. Only a caller-supplied key identifies a retry: a task id can name a whole MCP session. */
    claim(report, at) {
        const stage = report.evidence?.['stage'];
        if (stage !== undefined && stage !== 'immediate')
            return;
        if (/:(retention|correction)$/.test(report.taskId ?? '') || !existsSync(this.path))
            return;
        const owner = report.idempotencyKey
            ? createHash('sha256').update(report.idempotencyKey).digest('hex')
            : randomUUID();
        return this.locked((rows) => {
            const since = at.getTime() - ALLOCATION_TTL_MS;
            const recent = rows.filter((row) => row.asset_id === report.assetId && Date.parse(row.at) >= since);
            // Replay in journal order so that a rejection releases only its own allocation.
            const claims = new Map();
            for (const row of recent) {
                if (row.released)
                    claims.delete(row.allocation_id);
                else if (row.reported || row.owner)
                    claims.set(row.allocation_id, row);
            }
            for (const claim of claims.values()) {
                if (claim.owner === owner)
                    return claim.reported ? undefined : claim;
            }
            const free = recent.findLast((row) => !row.owner && !row.reported && !row.released && !claims.has(row.allocation_id));
            if (!free)
                return;
            const claim = { ...free, owner };
            this.log.append(claim);
            return claim;
        });
    }
    settle(claim, receipt, at) {
        // A terminal rejection can itself be named duplicate_report. An unknown receipt keeps the binding for retry.
        if (!receipt.terminal && !receipt.recorded && receipt.reason !== 'duplicate_report')
            return;
        this.locked((rows) => {
            const current = rows.findLast((row) => row.asset_id === claim.asset_id
                && row.allocation_id === claim.allocation_id
                && (row.owner || row.reported));
            if (!current || current.owner !== claim.owner || current.reported || current.released)
                return;
            this.log.append({
                ...claim,
                at: at.toISOString(),
                ...(receipt.terminal ? { released: true } : { reported: true }),
            });
        });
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
/** The Hub appends its trial Gene beyond what the caller asked for, so it is labelled as on trial and kept apart from the limit. */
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
    if (!allocationId)
        return report;
    return {
        ...report,
        allocationId,
        ...(report.evidence ? { evidence: { ...report.evidence, env: report.evidence['env'] ?? runtimeEnvClass(host) } } : {}),
    };
}