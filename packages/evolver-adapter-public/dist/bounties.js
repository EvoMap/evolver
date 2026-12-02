import { hub as hubNs, reference } from '@evomap/evolver-core';
import { HubClientError } from './hubFetch.js';
import { pollBountyResult } from './bountyStatus.js';
import { asRecord, clientErrorField, isRouteUnavailable, numField, strField } from './bountyWire.js';
const DRY_RUN_BOUNTY_ID = 'dry-run-bounty';
function normalizedSignals(raw) {
    if (!Array.isArray(raw))
        return undefined;
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (typeof item !== 'string')
            continue;
        const trimmed = item.trim().slice(0, hubNs.BOUNTY_SIGNAL_MAX_LENGTH);
        if (!trimmed)
            continue;
        const key = trimmed.toLowerCase();
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push(trimmed);
        if (out.length >= hubNs.BOUNTY_MAX_SIGNALS)
            break;
    }
    return out.length > 0 ? out : undefined;
}
function safeEndpoint(value) {
    return value && hubNs.isSafeRelativeEndpointPath(value) ? value : undefined;
}
function fallbackNumericFields(raw) {
    const settle = numField(raw, 'estimated_settle_minutes', 'estimatedSettleMinutes');
    const amount = numField(raw, 'default_amount', 'defaultAmount');
    const quota = numField(raw, 'free_quota_remaining', 'freeQuotaRemaining');
    return {
        ...(settle !== undefined && settle > 0 ? { estimatedSettleMinutes: settle } : {}),
        ...(amount !== undefined && amount >= 0 ? { defaultAmount: amount } : {}),
        ...(quota !== undefined && Number.isSafeInteger(quota) && quota >= 0 ? { freeQuotaRemaining: quota } : {}),
    };
}
/** Parse optional `bounty_fallback` metadata from a zero-hit `/a2a/fetch` response. Returns undefined when absent. */
export function parseBountyFallbackHint(body) {
    const payload = asRecord(body['payload']) ?? body;
    const raw = asRecord(payload['bounty_fallback'] ?? payload['bountyFallback'] ?? body['bounty_fallback'] ?? body['bountyFallback']);
    if (!raw)
        return undefined;
    const endpoint = safeEndpoint(strField(raw, 'endpoint'));
    const suggestedSignals = normalizedSignals(raw['suggested_signals'] ?? raw['suggestedSignals']);
    const reason = strField(raw, 'reason');
    const hasAvailable = typeof raw['available'] === 'boolean';
    if (!hasAvailable && !endpoint && !suggestedSignals && !reason)
        return undefined;
    return {
        available: hasAvailable ? raw['available'] : Boolean(endpoint),
        ...(endpoint ? { endpoint } : {}),
        ...(suggestedSignals ? { suggestedSignals } : {}),
        ...fallbackNumericFields(raw),
        ...(reason ? { reason } : {}),
    };
}
function createRejectionReceipt(body, payload) {
    const explicitError = strField(payload, 'error') ?? strField(body, 'error');
    if (payload['ok'] !== false && body['ok'] !== false && !explicitError)
        return undefined;
    const reason = strField(payload, 'reason', 'message') ?? strField(body, 'reason', 'message');
    return { ok: false, error: explicitError ?? 'bounty_create_rejected', ...(reason ? { reason } : {}), source: 'from_miss', raw: body };
}
function receiptIdentity(nested, payload) {
    const bountyId = strField(nested, 'bounty_id', 'bountyId', 'id') ?? strField(payload, 'bounty_id', 'bountyId');
    const taskId = strField(nested, 'task_id', 'taskId') ?? strField(payload, 'task_id', 'taskId');
    const questionId = strField(nested, 'question_id', 'questionId') ?? strField(payload, 'question_id', 'questionId');
    return { ...(bountyId ? { bountyId } : {}), ...(taskId ? { taskId } : {}), ...(questionId ? { questionId } : {}) };
}
function isDeduplicatedReceipt(nested, payload) {
    return payload['deduplicated'] === true || payload['duplicate'] === true || nested['deduplicated'] === true;
}
function receiptPollUrl(nested, payload, bountyId) {
    const raw = strField(nested, 'poll_url', 'pollUrl') ?? strField(payload, 'poll_url', 'pollUrl');
    return safeEndpoint(raw) ?? (bountyId ? `/bounty/${encodeURIComponent(bountyId)}` : undefined);
}
function parseCreateReceipt(body, requestedAmount) {
    const payload = asRecord(body['payload']) ?? body;
    const rejected = createRejectionReceipt(body, payload);
    if (rejected)
        return rejected;
    const nested = asRecord(payload['bounty']) ?? payload;
    const ids = receiptIdentity(nested, payload);
    if (!ids.bountyId && !ids.taskId && !ids.questionId) {
        return { ok: false, error: 'bounty_receipt_unconfirmed', source: 'from_miss', raw: body };
    }
    const pollUrl = receiptPollUrl(nested, payload, ids.bountyId);
    const status = strField(nested, 'status') ?? strField(payload, 'status') ?? 'open';
    const amount = numField(nested, 'amount', 'reward') ?? numField(payload, 'amount') ?? requestedAmount;
    return {
        ok: true,
        ...ids,
        status,
        ...(pollUrl ? { pollUrl } : {}),
        amount,
        ...(isDeduplicatedReceipt(nested, payload) ? { deduplicated: true } : {}),
        source: 'from_miss',
        raw: body,
    };
}
function mapLegacyQuestionReceipt(receipts, amount) {
    const first = receipts[0];
    if (!first || first.error || (!first.bountyId && !first.taskId)) {
        return { ok: false, error: first?.error ?? 'legacy_question_not_created', source: 'legacy_questions_fallback', ...(first?.raw !== undefined ? { raw: first.raw } : {}) };
    }
    return {
        ok: true,
        ...(first.bountyId ? { bountyId: first.bountyId } : {}),
        ...(first.taskId ? { taskId: first.taskId } : {}),
        status: 'open',
        ...(first.bountyId ? { pollUrl: `/bounty/${encodeURIComponent(first.bountyId)}` } : {}),
        amount,
        source: 'legacy_questions_fallback',
        raw: first.raw,
    };
}
function mapCreateClientError(err) {
    const errBody = asRecord(err.body) ?? {};
    const errPayload = asRecord(errBody['payload']) ?? errBody;
    const bountyId = strField(errPayload, 'bounty_id', 'bountyId');
    const taskId = strField(errPayload, 'task_id', 'taskId');
    const reason = clientErrorField(err, 'reason', 'message');
    return {
        ok: false,
        error: clientErrorField(err, 'error', 'code') ?? `hub_${err.status}`,
        ...(reason ? { reason } : {}),
        ...(bountyId ? { bountyId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(err.status === 409 ? { deduplicated: true } : {}),
        ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        source: 'from_miss',
        raw: err.body,
    };
}
async function createBountyFromMiss(deps, request, options) {
    reference.assertExecutionEligible(request, deps.referenceScope);
    const sanitized = hubNs.sanitizeBountyFromMissRequest(request);
    if (!sanitized.ok)
        return { ok: false, error: sanitized.code, reason: sanitized.reason, source: 'from_miss' };
    const clean = sanitized.request;
    if (deps.isDryRun()) {
        return { ok: true, bountyId: DRY_RUN_BOUNTY_ID, status: 'dry-run', amount: clean.amount, source: 'from_miss', raw: { dry_run: true, request: clean } };
    }
    const sender = deps.senderId()?.trim();
    const wireBody = {
        ...(sender ? { node_id: sender } : {}),
        question: clean.question,
        signals: clean.signals,
        amount: clean.amount,
        ...(clean.query ? { query: clean.query } : {}),
        ...(clean.idempotencyKey ? { idempotency_key: clean.idempotencyKey } : {}),
    };
    const headers = clean.idempotencyKey ? { 'idempotency-key': clean.idempotencyKey } : undefined;
    try {
        const body = await deps.http.call('POST', '/a2a/bounty/from-miss', wireBody, undefined, headers, options);
        return parseCreateReceipt(body, clean.amount);
    }
    catch (err) {
        if (!(err instanceof HubClientError))
            throw err;
        if (isRouteUnavailable(err)) {
            const receipts = await deps.submitLegacyQuestion({ question: clean.question, signals: clean.signals, amount: clean.amount });
            return mapLegacyQuestionReceipt(receipts, clean.amount);
        }
        return mapCreateClientError(err);
    }
}
export function createPublicBountyCapability(deps) {
    return {
        createFromMiss: (request, options) => createBountyFromMiss(deps, request, options),
        pollResult: (bountyId, options) => pollBountyResult(deps, bountyId, options),
    };
}