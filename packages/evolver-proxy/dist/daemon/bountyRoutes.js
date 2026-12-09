import { hub as hubNs, mailbox, reference } from '@evomap/evolver-core';
import { HubClientError, isWinningBountyCapsule } from '@evomap/evolver-adapter-public';
const MAX_SESSION_ID_LENGTH = 128;
const MAX_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 100;
export function createMailboxBountyBudgetStore(store, runtimeNamespace = 'default') {
    const key = `bounty_budget:daily:v1:${runtimeNamespace}`;
    return {
        read: () => store.getState(key),
        write: (serialized) => { store.setState(key, serialized); },
    };
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function modeMismatch(expected, actual) {
    if (typeof expected !== 'string' || !expected.trim())
        return false;
    return expected.trim().toLowerCase() !== (actual ?? 'public');
}
function parseSessionId(body) {
    const raw = body['session_id'] ?? body['sessionId'];
    if (typeof raw !== 'string')
        return 'default';
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, MAX_SESSION_ID_LENGTH) : 'default';
}
function parseMode(raw) {
    if (raw === undefined || raw === 'miss')
        return 'miss';
    return raw === 'manual' ? raw : undefined;
}
function parseOptionalTimeout(raw) {
    if (raw === undefined)
        return undefined;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_TIMEOUT_MS || raw > MAX_TIMEOUT_MS)
        return null;
    return raw;
}
function receiptFailureStatus(receipt) {
    if (receipt.error === 'insufficient_credits' || receipt.error === 'credit_shortage')
        return 402;
    if (receipt.retryAfterMs !== undefined || receipt.error === 'rate_limited')
        return 429;
    if (receipt.error === 'duplicate_bounty')
        return 409;
    if (receipt.error === 'bounty_receipt_unconfirmed')
        return 502;
    return 422;
}
function validOptionalSignals(value) {
    return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}
function validOptionalAmount(value) {
    return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}
function validOptionalNonEmptyString(value) {
    return value === undefined || (typeof value === 'string' && value.trim().length > 0);
}
function parseFromMissBody(body) {
    const question = body['question'];
    if (typeof question !== 'string' || !question.trim())
        return { ok: false, error: 'bounty_question_required' };
    const rawSignals = body['signals'];
    if (!validOptionalSignals(rawSignals))
        return { ok: false, error: 'bounty_invalid_signals' };
    const rawAmount = body['amount'];
    if (!validOptionalAmount(rawAmount))
        return { ok: false, error: 'bounty_invalid_amount' };
    const rawQuery = body['query'];
    if (rawQuery !== undefined && typeof rawQuery !== 'string')
        return { ok: false, error: 'bounty_invalid_query' };
    const rawIdem = body['idempotency_key'] ?? body['idempotencyKey'];
    if (!validOptionalNonEmptyString(rawIdem))
        return { ok: false, error: 'bounty_invalid_idempotency_key' };
    return {
        ok: true,
        request: {
            question,
            ...(rawSignals !== undefined ? { signals: rawSignals } : {}),
            ...(rawAmount !== undefined ? { amount: rawAmount } : {}),
            ...(rawQuery !== undefined ? { query: rawQuery } : {}),
            ...(rawIdem !== undefined ? { idempotencyKey: rawIdem } : {}),
        },
    };
}
function checkCommonGuards(ctx, body, deps) {
    if (modeMismatch(body['expected_hub_mode'], deps.hubMode)) {
        ctx.json(409, { ok: false, error: 'proxy_hub_mode_mismatch' });
        return false;
    }
    if (deps.hubAuthFailed()) {
        ctx.json(401, deps.hubAuthFailureBody({ ok: false }));
        return false;
    }
    if (!deps.hub.bounties) {
        ctx.json(501, { ok: false, error: 'bounty_unsupported' });
        return false;
    }
    return true;
}
function writeCreateFailureReceipt(ctx, receipt) {
    ctx.json(receiptFailureStatus(receipt), {
        ok: false,
        error: receipt.error ?? 'bounty_create_failed',
        ...(receipt.reason ? { reason: receipt.reason } : {}),
        ...(receipt.bountyId ? { bountyId: receipt.bountyId } : {}),
        ...(receipt.deduplicated ? { deduplicated: true } : {}),
        ...(receipt.retryAfterMs !== undefined ? { retryAfterMs: receipt.retryAfterMs } : {}),
        ...(receipt.source ? { source: receipt.source } : {}),
    });
}
function writeCreateException(ctx, error, amount, reservation, deps) {
    if (deps.isAuthError(error)) {
        reservation.release();
        deps.markHubAuthFailed(error);
        ctx.json(401, deps.hubAuthFailureBody({ ok: false }));
        return;
    }
    if (amount > 0 && !(error instanceof HubClientError))
        reservation.commit();
    else
        reservation.release();
    ctx.json(502, { ok: false, error: deps.formatError(error) });
}
function checkCreatePolicyGuards(ctx, body, deps) {
    if (modeMismatch(body['expected_hub_mode'], deps.hubMode)) {
        ctx.json(409, { ok: false, error: 'proxy_hub_mode_mismatch' });
        return false;
    }
    if (deps.shadowMode) {
        ctx.json(403, { ok: false, error: 'shadow_mode' });
        return false;
    }
    if (!checkCommonGuards(ctx, body, deps))
        return false;
    if (!reference.isExecutionEligible(body, deps.referenceScope)) {
        ctx.json(403, { ok: false, error: 'reference_not_execution_evidence' });
        return false;
    }
    return true;
}
function prepareCreate(ctx, deps, scope, sanitized, missId) {
    const challenge = deps.consent.prepare(scope, sanitized, missId, deps.now());
    if (!challenge) {
        ctx.json(409, { ok: false, error: 'bounty_verified_miss_required' });
        return true;
    }
    const { idempotencyKey: _idempotencyKey, ...request } = sanitized;
    ctx.json(200, { challenge, preview: { request, mode: scope.mode, hubMode: scope.hubMode } });
    return true;
}
async function handleCreateFromMiss(ctx, deps, prepare = false) {
    const body = asRecord(await ctx.readJson());
    if (!checkCreatePolicyGuards(ctx, body, deps))
        return true;
    const parsed = parseFromMissBody(body);
    if (!parsed.ok) {
        ctx.json(400, { ok: false, error: parsed.error });
        return true;
    }
    const sanitized = hubNs.sanitizeBountyFromMissRequest(parsed.request, { env: deps.sanitizeEnv });
    if (!sanitized.ok) {
        ctx.json(422, { ok: false, error: sanitized.code, reason: sanitized.reason, violations: sanitized.violations });
        return true;
    }
    const sessionId = parseSessionId(body);
    const mode = parseMode(body['mode']);
    if (!mode) {
        ctx.json(400, { ok: false, error: 'bounty_invalid_mode' });
        return true;
    }
    const scope = { sessionId, nodeId: deps.nodeId(), mode, hubMode: deps.hubMode ?? 'public' };
    if (prepare)
        return prepareCreate(ctx, deps, scope, sanitized.request, body['miss_id']);
    const restoreUnsentMiss = deps.consent.consume(scope, sanitized.request, body['challenge'], body['attestation'], deps.now(), deps.ipcToken);
    if (!restoreUnsentMiss) {
        ctx.json(403, { ok: false, error: hubNs.BOUNTY_CONFIRMATION_REQUIRED });
        return true;
    }
    const reservation = deps.budget.reserve(sanitized.request.amount, sessionId, deps.now());
    if (!reservation.ok) {
        // The local budget refused before dispatch. The challenge itself stays consumed.
        restoreUnsentMiss();
        ctx.json(reservation.httpStatus, { ok: false, error: reservation.code, reason: reservation.reason, ...(reservation.snapshot ? { budget: reservation.snapshot } : {}) });
        return true;
    }
    try {
        const receipt = await deps.hub.bounties.createFromMiss(sanitized.request);
        if (receipt.ok) {
            if (receipt.deduplicated)
                reservation.release();
            else
                reservation.commit();
            ctx.json(200, { ...receipt, sanitized: { redactions: sanitized.redactions }, budget: deps.budget.snapshot(sessionId, deps.now()) });
            return true;
        }
        reservation.release();
        writeCreateFailureReceipt(ctx, receipt);
    }
    catch (error) {
        writeCreateException(ctx, error, sanitized.request.amount, reservation, deps);
    }
    return true;
}
function parseStatusBody(body) {
    const bountyId = hubNs.normalizeBountyId(body['bounty_id'] ?? body['bountyId']);
    if (!bountyId)
        return { ok: false, error: 'invalid_bounty_id' };
    const rawFetchAsset = body['fetch_asset'] ?? body['fetchAsset'];
    if (rawFetchAsset !== undefined && typeof rawFetchAsset !== 'boolean')
        return { ok: false, error: 'invalid_fetch_asset' };
    const timeoutMs = parseOptionalTimeout(body['timeout_ms'] ?? body['timeoutMs']);
    if (timeoutMs === null)
        return { ok: false, error: 'invalid_timeout_ms' };
    return {
        ok: true,
        bountyId,
        options: {
            ...(rawFetchAsset !== undefined ? { fetchAsset: rawFetchAsset } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
    };
}
async function handleBountyStatus(ctx, deps) {
    const body = asRecord(await ctx.readJson());
    if (!checkCommonGuards(ctx, body, deps))
        return true;
    const parsed = parseStatusBody(body);
    if (!parsed.ok) {
        ctx.json(400, { ok: false, error: parsed.error });
        return true;
    }
    const wantsAsset = parsed.options.fetchAsset !== false;
    const reviewUnavailable = wantsAsset && deps.reviewUnavailable();
    try {
        const options = reviewUnavailable ? { ...parsed.options, fetchAsset: false } : parsed.options;
        const result = await deps.hub.bounties.pollResult(parsed.bountyId, options);
        if (!result.ok) {
            const status = result.error === 'bounty_not_found' ? 404 : result.error === 'invalid_bounty_id' ? 400 : 502;
            ctx.json(status, { ok: false, bountyId: result.bountyId, error: result.error ?? 'bounty_status_failed' });
            return true;
        }
        if (result.bountyId !== parsed.bountyId) {
            ctx.json(502, { ok: false, bountyId: parsed.bountyId, error: 'bounty_status_identity_mismatch' });
            return true;
        }
        ctx.json(200, bountyStatusForCaller(result, wantsAsset, reviewUnavailable, deps));
    }
    catch (error) {
        if (deps.isAuthError(error)) {
            deps.markHubAuthFailed(error);
            ctx.json(401, deps.hubAuthFailureBody({ ok: false }));
            return true;
        }
        ctx.json(502, { ok: false, error: deps.formatError(error) });
    }
    return true;
}
function publicBountyStatus(result, wantsAsset) {
    const { bountyId, status, settled, matchedAssetId, question, taskId, amount, assetFetchError } = result;
    // External adapters may include submission content outside the typed fields.
    return {
        ok: true, bountyId, status: typeof status === 'string' ? status : 'unknown', settled: settled === true,
        ...(typeof matchedAssetId === 'string' ? { matchedAssetId } : {}),
        ...(typeof question === 'string' ? { question } : {}),
        ...(typeof taskId === 'string' ? { taskId } : {}),
        ...(typeof amount === 'number' && Number.isFinite(amount) ? { amount } : {}),
        ...(wantsAsset && typeof assetFetchError === 'string' ? { assetFetchError } : {}),
    };
}
function bountyStatusForCaller(result, wantsAsset, reviewUnavailable, deps) {
    const { asset } = result;
    const status = publicBountyStatus(result, wantsAsset);
    if (!wantsAsset || !status.settled)
        return status;
    const matchedId = status.matchedAssetId;
    if (matchedId && reviewUnavailable)
        return { ...status, asset: null, assetFetchError: 'review_unavailable' };
    if (!asset)
        return asset === null ? { ...status, asset } : status;
    if (!matchedId || !isWinningBountyCapsule(asset, matchedId)) {
        return { ...status, asset: null, assetFetchError: 'bounty_asset_identity_unverified' };
    }
    if (!deps.admitAsset(asset))
        return { ...status, asset: null, assetFetchError: 'bounty_asset_withheld' };
    return { ...status, asset };
}
export async function handleBountyRoute(ctx, deps) {
    if (ctx.route === 'POST /bounty/prepare')
        return handleCreateFromMiss(ctx, deps, true);
    if (ctx.route === 'POST /bounty/from-miss')
        return handleCreateFromMiss(ctx, deps);
    if (ctx.route === 'POST /bounty/status')
        return handleBountyStatus(ctx, deps);
    return false;
}