import { assetstore, hub as hubNs } from '@evomap/evolver-core';
import { AuthError, HubClientError, HubServerError, HubUnreachableError } from './hubFetch.js';
import { assetMatchesId } from './hubReuse.js';
import { asRecord, clientErrorField, isRouteNotFound, numField, strField } from './bountyWire.js';
const STATUS_MAP = {
    settled: 'settled', paid: 'settled', awarded: 'settled',
    completed: 'completed', resolved: 'completed',
    matched: 'matched',
    open: 'open', pending: 'open', active: 'open',
    claimed: 'claimed', in_progress: 'claimed',
    submitted: 'submitted',
    pending_review: 'pending_review', reviewing: 'pending_review',
    expired: 'expired',
    cancelled: 'cancelled', canceled: 'cancelled', closed: 'cancelled', rejected: 'cancelled', trashed: 'cancelled',
};
function matchedAssetIds(row, payload) {
    const winningSubmission = asRecord(row['winning_submission'] ?? row['winningSubmission']);
    const settlement = asRecord(row['settlement']);
    const ids = new Set([
        strField(row, 'matched_asset_id', 'matchedAssetId', 'winning_asset_id', 'winningAssetId', 'settled_asset_id', 'settledAssetId', 'solution_asset_id', 'answer_asset_id'),
        strField(payload, 'matched_asset_id', 'matchedAssetId', 'winning_asset_id', 'winningAssetId'),
        winningSubmission && strField(winningSubmission, 'asset_id', 'assetId'),
        settlement && strField(settlement, 'asset_id', 'assetId'),
    ]);
    ids.delete(undefined);
    return ids;
}
function statusRouteUnavailable(error) {
    if (error instanceof HubClientError && isRouteNotFound(error))
        return true;
    const status = error instanceof HubClientError || error instanceof HubServerError
        ? error.status : error instanceof HubUnreachableError ? error.details.status : undefined;
    return status === 405 || status === 501;
}
function statusFailure(error) {
    if (!(error instanceof HubClientError))
        throw error;
    return { ok: false, error: clientErrorField(error, 'error', 'code') ?? `hub_${error.status}`, raw: error.body };
}
async function fetchBountyRecord(http, bountyId, options) {
    const encoded = encodeURIComponent(bountyId);
    try {
        return { ok: true, body: await http.call('GET', `/bounty/${encoded}`, undefined, undefined, undefined, options) };
    }
    catch (err) {
        if (!statusRouteUnavailable(err))
            return statusFailure(err);
    }
    try {
        return { ok: true, body: await http.call('GET', `/a2a/bounty/${encoded}`, undefined, undefined, undefined, options) };
    }
    catch (err) {
        return statusFailure(err);
    }
}
export function isWinningBountyCapsule(asset, assetId) {
    if (asset.type !== 'Capsule' || asset.asset_id !== assetId || !/^sha256:[0-9a-f]{64}$/.test(assetId))
        return false;
    try {
        assetstore.assertCapsuleGeneBinding(asset);
        return assetMatchesId(asset, assetId);
    }
    catch {
        return false;
    }
}
async function harvestSettledAsset(deps, matchedAssetId, options) {
    if (!/^sha256:[0-9a-f]{64}$/.test(matchedAssetId)) {
        return { asset: null, assetFetchError: 'bounty_asset_identity_unverified' };
    }
    try {
        const asset = await deps.fetchAssetById(matchedAssetId, {
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
        if (asset && !isWinningBountyCapsule(asset, matchedAssetId)) {
            return { asset: null, assetFetchError: 'bounty_asset_identity_unverified' };
        }
        return { asset };
    }
    catch (err) {
        if (err instanceof AuthError)
            throw err;
        return { asset: null, assetFetchError: err instanceof Error ? err.message : String(err) };
    }
}
function readLifecycleStatus(row, payload) {
    const rawStatus = (strField(row, 'status', 'bounty_status', 'bountyStatus') ?? strField(payload, 'status', 'bounty_status', 'bountyStatus'))?.toLowerCase();
    return rawStatus && Object.hasOwn(STATUS_MAP, rawStatus) ? STATUS_MAP[rawStatus] : 'unknown';
}
function parseBountySnapshot(body, requestedId, wantsAsset) {
    const payload = asRecord(body['payload']) ?? body;
    const row = asRecord(payload['bounty']) ?? payload;
    const status = readLifecycleStatus(row, payload);
    const settled = status === 'settled' || status === 'completed';
    const receiptIds = [strField(row, 'bounty_id', 'bountyId', 'id'), strField(payload, 'bounty_id', 'bountyId')];
    if (receiptIds.some((id) => id !== undefined && id !== requestedId)) {
        return { ok: false, bountyId: requestedId, status: 'unknown', settled: false, error: 'bounty_status_identity_mismatch' };
    }
    const winnerIds = matchedAssetIds(row, payload);
    const matchedAssetId = winnerIds.size === 1 ? winnerIds.values().next().value : undefined;
    const question = strField(row, 'question', 'title');
    const taskId = strField(row, 'task_id', 'taskId');
    const amount = numField(row, 'amount', 'reward');
    return {
        ok: true,
        bountyId: requestedId,
        status,
        settled,
        ...(question ? { question } : {}),
        ...(taskId ? { taskId } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(matchedAssetId ? { matchedAssetId } : {}),
        ...(wantsAsset && settled && winnerIds.size > 1 ? { asset: null, assetFetchError: 'bounty_asset_identity_unverified' } : {}),
        raw: body,
    };
}
export async function pollBountyResult(deps, bountyId, options) {
    const normalizedId = hubNs.normalizeBountyId(bountyId);
    if (!normalizedId)
        return { ok: false, bountyId: String(bountyId ?? ''), status: 'unknown', settled: false, error: 'invalid_bounty_id' };
    const fetched = await fetchBountyRecord(deps.http, normalizedId, options);
    if (!fetched.ok) {
        return { ok: false, bountyId: normalizedId, status: 'unknown', settled: false, error: fetched.error, ...(fetched.raw !== undefined ? { raw: fetched.raw } : {}) };
    }
    const wantsAsset = options?.fetchAsset !== false;
    const snapshot = parseBountySnapshot(fetched.body, normalizedId, wantsAsset);
    if (!snapshot.ok || !snapshot.settled || !snapshot.matchedAssetId || !wantsAsset)
        return snapshot;
    const harvested = await harvestSettledAsset(deps, snapshot.matchedAssetId, options);
    return { ...snapshot, asset: harvested.asset, ...(harvested.assetFetchError ? { assetFetchError: harvested.assetFetchError } : {}) };
}