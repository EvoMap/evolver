import { hub } from '@evomap/evolver-core';
import { lstatSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DiscoveryError, discoverWithRetry, discoveryHttpError, isDiscoveryPath } from './discovery.js';
export class ProxyHttpError extends Error {
    status;
    path;
    constructor(message, status, path) {
        super(message);
        this.status = status;
        this.path = path;
    }
}
export function safeReverificationRecovery(value) {
    const input = recordValue(value);
    const ids = (candidate) => Array.isArray(candidate)
        ? [...new Set(candidate.slice(0, 2).filter((id) => typeof id === 'string' && /^sha256:[0-9a-f]{64}$/.test(id)))] : [];
    return {
        stored: typeof input['stored'] === 'boolean' ? input['stored'] : null,
        binding_registered: typeof input['binding_registered'] === 'boolean' ? input['binding_registered'] : null,
        source_asset_ids: ids(input['source_asset_ids']),
        asset_ids: ids(input['asset_ids']),
    };
}
const REVERIFICATION_FAILURE_REASONS = new Set([
    'proxy_hub_mode_mismatch', 'bundle_persistence_unsupported',
    ...['invalid_options', 'pair_required', 'unavailable', 'aborted', 'timeout', 'failed', 'invalid_wire',
        'invalid_validation', 'candidate_changed', 'execution_failed', 'execution_mismatch', 'execution_unsafe',
        'leak_blocked'].map((reason) => `publish_reverification_${reason}`),
]);
const BOUNTY_PREVIEW_TIMEOUT_MS = 5_000;
const DEFAULT_PROXY_TIMEOUT_MS = 120_000;
export class ProxyDistillSubmissionConflictError extends ProxyHttpError {
    code = hub.ATOMIC_DISTILL_SUBMISSION_CONFLICT;
    constructor() { super(hub.ATOMIC_DISTILL_SUBMISSION_CONFLICT, 409, '/conversation/distill'); }
}
export class ProxyReverificationError extends Error {
    recovery;
    constructor(reason, recovery) {
        super(REVERIFICATION_FAILURE_REASONS.has(reason) ? reason : 'publish_reverification_failed');
        this.name = 'ProxyReverificationError';
        this.recovery = safeReverificationRecovery(recovery);
    }
}
export class EvolverProxyClient {
    baseUrl;
    token;
    fetchFn;
    expectedHubMode;
    defaultTimeoutMs;
    defaultSignalGetter;
    reloadSettings;
    constructor(opts) {
        this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
        this.token = opts.token;
        this.expectedHubMode = opts.expectedHubMode;
        this.defaultTimeoutMs = opts.defaultTimeoutMs === undefined ? DEFAULT_PROXY_TIMEOUT_MS : Math.max(0, opts.defaultTimeoutMs);
        this.fetchFn = opts.fetchFn ?? globalFetch;
        this.reloadSettings = opts.reloadSettings;
    }
    /** Register a dynamic caller cancellation signal applied to proxy requests when active. */
    setDefaultSignal(getter) {
        this.defaultSignalGetter = getter;
    }
    status(opts = {}) {
        return this.call('GET', '/proxy/status', undefined, opts);
    }
    reference(operation, input) {
        return this.call('POST', `/reference/${operation}`, this.modeBoundBody(input));
    }
    search(args) {
        const expectedHubMode = args.expectedHubMode ?? this.expectedHubMode;
        return this.discover('/asset/search', {
            ...(args.text ? { text: args.text } : {}),
            ...(args.signalsAny && args.signalsAny.length > 0 ? { signals: args.signalsAny } : {}),
            ...(args.kind ? { kind: args.kind } : {}),
            ...(args.category ? { category: args.category } : {}),
            ...(args.gene ? { gene: args.gene } : {}),
            ...(args.bountySessionId ? { bounty_session_id: args.bountySessionId } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
            ...(expectedHubMode ? { expected_hub_mode: expectedHubMode } : {}),
        }, args.timeoutMs);
    }
    searchRecipes(args) {
        const expectedHubMode = args.expectedHubMode ?? this.expectedHubMode;
        return this.discover('/recipe/search', {
            ...(args.q ? { q: args.q } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
            ...(args.cursor ? { cursor: args.cursor } : {}),
            ...(args.sort ? { sort: args.sort } : {}),
            ...(expectedHubMode ? { expected_hub_mode: expectedHubMode } : {}),
        }, args.timeoutMs);
    }
    expressRecipe(args) {
        return this.recipeExecution('express', args);
    }
    async recipeExecution(operation, input) {
        const parsed = hub.parseRecipeExecutionInput(operation, input);
        let result;
        try {
            result = await this.callRecipe(operation, parsed);
        }
        catch (error) {
            if (error instanceof hub.RecipeExecutionError)
                throw error;
            throw new hub.RecipeExecutionError('recipe_proxy_unreachable', 503);
        }
        const validated = hub.recipeExecutionResponses[operation].safeParse(result);
        if (!validated.success)
            throw new hub.RecipeExecutionError(`recipe_${operation}_response_invalid`, 502);
        return validated.data;
    }
    async callRecipe(operation, input) {
        let connection = this.connectionSnapshot();
        let identity;
        try {
            identity = await this.recipeIdentity(connection);
        }
        catch (error) {
            if (error instanceof hub.RecipeExecutionError && error.status !== 401)
                throw error;
            if (!this.reloadFromSettings(connection))
                throw error;
            connection = this.connectionSnapshot();
            identity = await this.recipeIdentity(connection);
        }
        const body = { ...recordValue(this.modeBoundBody(input)), expected_recipe_scope: identity.scope };
        const path = `/recipe/${operation}`;
        let result;
        try {
            result = await this.callOnce('POST', path, body, {}, connection, true);
        }
        catch {
            if (!this.reloadFromSettings(connection))
                throw new hub.RecipeExecutionError('recipe_proxy_unreachable', 503);
            connection = this.connectionSnapshot();
            await this.assertRecipeIdentity(connection, identity);
            return this.recipeResult(await this.callOnce('POST', path, body, {}, connection, true), path);
        }
        if (result.status === 401 && this.reloadFromSettings(connection)) {
            connection = this.connectionSnapshot();
            await this.assertRecipeIdentity(connection, identity);
            result = await this.callOnce('POST', path, body, {}, connection, true);
        }
        return this.recipeResult(result, path);
    }
    async recipeIdentity(connection) {
        const response = await this.callOnce('GET', '/proxy/status', undefined, {}, connection, true);
        if (!response.ok)
            throw new hub.RecipeExecutionError('recipe_proxy_identity_unavailable', response.status);
        const status = recordValue(response.parsed);
        const mode = status['hub_mode'];
        const node = status['node_id'];
        const scope = status['recipe_execution_scope'];
        if (typeof mode !== 'string' || mode !== (this.expectedHubMode ?? 'public'))
            throw new hub.RecipeExecutionError('proxy_hub_mode_mismatch', 409);
        if (typeof node !== 'string' || !node || typeof scope !== 'string' || !scope)
            throw new hub.RecipeExecutionError('recipe_identity_scope_required', 409);
        return { mode, node, scope };
    }
    async assertRecipeIdentity(connection, original) {
        const next = await this.recipeIdentity(connection);
        if (next.mode !== original.mode || next.node !== original.node || next.scope !== original.scope)
            throw new hub.RecipeExecutionError('recipe_identity_scope_mismatch', 409);
    }
    recipeResult(result, path) {
        if (result.ok)
            return result.parsed;
        throw this.proxyError(result, path);
    }
    fetchAsset(args) {
        const expectedHubMode = args.expectedHubMode ?? this.expectedHubMode;
        return this.call('POST', '/asset/fetch', {
            ...(args.assetId ? { asset_id: args.assetId } : {}),
            ...(args.assetIds ? { asset_ids: args.assetIds } : {}),
            ...(expectedHubMode ? { expected_hub_mode: expectedHubMode } : {}),
        });
    }
    searchAgents(args) {
        return this.discover('/agent/search', agentDirectoryBody(args), args.timeoutMs);
    }
    getAgentProfile(agentId, timeoutMs) {
        return this.discover('/agent/profile', { agent_id: agentId, ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}) }, timeoutMs);
    }
    discoverAgentsForTask(args) {
        return this.discover('/agent/discover', {
            title: args.title,
            ...(args.description ? { description: args.description } : {}),
            ...agentDirectoryBody(args),
        }, args.timeoutMs);
    }
    async createBountyFromMiss(args, confirm) {
        if (!confirm)
            throw new hub.BountyConfirmationError(hub.BOUNTY_CONFIRMATION_REQUIRED);
        // Refresh before previewing a new request. Never swap endpoints once confirmation starts.
        this.reloadFromSettings();
        const connection = this.connectionSnapshot();
        const body = this.modeBoundBody({
            question: args.question,
            signals: args.signals,
            amount: args.amount,
            ...(args.query ? { query: args.query } : {}),
            ...(args.idempotencyKey ? { idempotency_key: args.idempotencyKey } : {}),
            session_id: args.sessionId,
            mode: args.mode,
        });
        const preparePath = '/bounty/prepare';
        const prepared = await this.callOnce('POST', preparePath, { ...recordValue(body), ...(args.missId ? { miss_id: args.missId } : {}) }, { signal: AbortSignal.timeout(BOUNTY_PREVIEW_TIMEOUT_MS) }, connection);
        if (!prepared.ok)
            throw this.bountyError(prepared, preparePath);
        const { challenge, preview } = recordValue(prepared.parsed);
        const parsedPreview = parseBountyPreview(preview, args, this.expectedHubMode ?? 'public');
        if (typeof challenge !== 'string' || !/^[0-9a-f-]{36}$/.test(challenge) || !parsedPreview) {
            throw new hub.BountyConfirmationError(hub.BOUNTY_CONFIRMATION_REQUIRED);
        }
        await confirm(parsedPreview);
        // The local challenge binds a single authenticated endpoint; never replay a write on a new connection.
        const path = '/bounty/from-miss';
        const created = await this.callOnce('POST', path, {
            ...recordValue(body), challenge, attestation: hub.attestBountyConfirmation(connection.token, challenge),
        }, {}, connection);
        if (!created.ok)
            throw this.bountyError(created, path);
        return created.parsed;
    }
    getBountyStatus(args) {
        const expectedHubMode = args.expectedHubMode ?? this.expectedHubMode;
        return this.call('POST', '/bounty/status', {
            bounty_id: args.bountyId,
            ...(args.fetchAsset !== undefined ? { fetch_asset: args.fetchAsset } : {}),
            ...(args.timeoutMs !== undefined ? { timeout_ms: args.timeoutMs } : {}),
            ...(expectedHubMode ? { expected_hub_mode: expectedHubMode } : {}),
        });
    }
    discover(path, body, timeoutMs) {
        return discoverWithRetry((signal) => this.call('POST', path, body, { signal }), timeoutMs);
    }
    submitAsset(asset) {
        // MCP publishing remains durable and outage-tolerant; the bare route is reserved for V1 synchronous callers.
        return this.call('POST', '/asset/submit?mode=async', this.modeBoundBody({
            assets: [asset],
            request_id: randomUUID(),
        }));
    }
    submitAssetBundle(bundle) {
        return this.call('POST', '/asset/submit', this.modeBoundBody(bundle));
    }
    authorizeAssetPublication(bundle, opts = {}) {
        return this.call('POST', '/asset/authorize-publish', this.modeBoundBody(bundle), {
            signal: this.verificationSignal(opts.signal),
        });
    }
    async reverifyAssets(input, opts = {}) {
        // 重新执行不是只读重试：连接失败或凭据轮换后也不能自动重复一次宿主执行。
        const connection = this.connectionSnapshot();
        const bounded = { signal: this.verificationSignal(opts.signal) };
        const sourceIds = input.assets.slice(0, 2).map((asset) => recordValue(asset)['asset_id']);
        let attempted = false;
        try {
            if (bounded.signal.aborted)
                throw new Error('publish_reverification_aborted');
            if (this.expectedHubMode === 'private')
                await this.verifyExpectedHubMode(connection, bounded);
            if (bounded.signal.aborted)
                throw new Error('publish_reverification_aborted');
            attempted = true;
            const result = await this.callOnce('POST', '/asset/reverify', this.modeBoundBody(input), bounded, connection);
            if (!result.ok) {
                const body = recordValue(result.parsed);
                throw new ProxyReverificationError(typeof body['error'] === 'string' ? body['error'] : '', {
                    ...safeReverificationRecovery(body), source_asset_ids: sourceIds,
                });
            }
            return this.acceptResult(result, '/asset/reverify');
        }
        catch (error) {
            if (error instanceof ProxyReverificationError)
                throw error;
            const reason = bounded.signal.aborted
                ? (bounded.signal.reason instanceof Error && bounded.signal.reason.name === 'TimeoutError'
                    ? 'publish_reverification_timeout' : 'publish_reverification_aborted')
                : error instanceof Error ? error.message : '';
            // 发出请求后丢失响应，不能推断宿主未登记或未写入；禁止凭据刷新重试。
            throw new ProxyReverificationError(reason, {
                stored: attempted ? null : false, binding_registered: attempted ? null : false,
                source_asset_ids: sourceIds,
            });
        }
    }
    verificationSignal(signal) {
        const deadline = AbortSignal.timeout(30_000);
        return signal ? AbortSignal.any([signal, deadline]) : deadline;
    }
    /** Pre-publish dry-run: the hub runs its quality + content-safety gate but stores nothing and charges no credits. */
    validateAsset(asset) {
        return this.validateAssetBundle({ assets: [asset] });
    }
    validateAssetBundle(bundle) {
        return this.call('POST', '/asset/validate', this.modeBoundBody(bundle));
    }
    distillConversation(input) {
        return this.call('POST', '/conversation/distill', this.modeBoundBody(input));
    }
    recordReuseResult(args) {
        const expectedHubMode = args.expectedHubMode ?? this.expectedHubMode;
        return this.call('POST', '/asset/reuse-result', {
            asset_id: args.assetId,
            outcome: args.outcome,
            ...(args.idempotencyKey ? { idempotency_key: args.idempotencyKey } : {}),
            ...(args.taskId ? { task_id: args.taskId } : {}),
            ...(args.traceId ? { trace_id: args.traceId } : {}),
            ...(args.timeSavedSeconds !== undefined ? { time_saved_seconds: args.timeSavedSeconds } : {}),
            ...(args.reason ? { reason: args.reason } : {}),
            ...(args.evidence ? { evidence: args.evidence } : {}),
            ...(expectedHubMode ? { expected_hub_mode: expectedHubMode } : {}),
            ...(args.expectedHubDestinationId ? { expected_hub_destination_id: args.expectedHubDestinationId } : {}),
        });
    }
    async triggerFeedback(action, runId, remote = false) {
        if (!runId.trim() || Buffer.byteLength(runId) > 256 || (action === 'get' && remote))
            throw new Error('trigger_feedback_invalid_input');
        const connection = this.connectionSnapshot();
        const path = `/trigger-feedback/${action}`;
        const result = await this.callOnce('POST', path, { run_id: runId, ...(remote ? { remote } : {}) }, {}, connection);
        if (!result.ok)
            throw this.proxyError(result, path);
        return result.parsed;
    }
    modeBoundBody(input) {
        if (!this.expectedHubMode || !input || typeof input !== 'object' || Array.isArray(input))
            return input;
        const body = input;
        return { ...body, expected_hub_mode: body['expected_hub_mode'] ?? this.expectedHubMode };
    }
    async call(method, path, body, opts = {}) {
        const feedbackRequest = method.toUpperCase() === 'POST'
            && new URL(path, 'http://127.0.0.1').pathname === '/asset/reuse-result';
        const destination = recordValue(body)['expected_hub_destination_id'];
        const declaredMode = recordValue(body)['expected_hub_mode'];
        const recoveryMode = declaredMode === 'private' || declaredMode === 'public' ? declaredMode : this.expectedHubMode;
        const recoveryDestination = feedbackRequest && typeof destination === 'string' && /^sha256:[0-9a-f]{64}$/.test(destination)
            ? destination : undefined;
        let connection = this.connectionSnapshot();
        let settingsReloaded = false;
        let mutationDispatched = false;
        let reuseResultDispatched = false;
        let reuseResultAttempts = 0;
        const dispatch = () => {
            const requestPath = new URL(`${connection.baseUrl}${path}`).pathname;
            mutationDispatched = !['GET', 'HEAD'].includes(method.toUpperCase()) && !isDiscoveryPath(requestPath);
            reuseResultDispatched = method.toUpperCase() === 'POST'
                && requestPath === '/asset/reuse-result';
            if (reuseResultDispatched)
                reuseResultAttempts++;
            return this.callOnce(method, path, body, opts, connection);
        };
        let result;
        try {
            if (path !== '/proxy/status' && this.expectedHubMode === 'private') {
                await this.verifyExpectedHubMode(connection, opts, isDiscoveryPath(path));
            }
            result = await dispatch();
        }
        catch (err) {
            // A lost/invalid response may follow a committed report. Changing settings
            // does not authorize resending it, including legacy/MCP reports without a binding.
            // The native transport can prove one narrower case: a loopback connect()
            // refused before any POST bytes reached the old proxy. Never infer this from
            // a custom fetch, response loss, timeout, or a second send attempt.
            // No-start alone cannot authorize moving unbound feedback to another Hub.
            if (reuseResultDispatched && reuseResultAttempts === 1 && this.expectedHubMode === 'private'
                && recoveryDestination !== undefined
                && nativeLoopbackConnectionRefused(err, this.fetchFn, connection, path)) {
                mutationDispatched = false;
                reuseResultDispatched = false;
            }
            // A stable request id only deduplicates inside one proxy store. A lost
            // mutation response cannot authorize sending it to a replacement proxy.
            if (!mutationDispatched && !reuseResultDispatched && (!feedbackRequest || recoveryDestination !== undefined)
                && this.reloadFromSettings(connection)) {
                settingsReloaded = true;
                connection = this.connectionSnapshot();
                await this.verifyReloadedHubMode(path, connection, opts, recoveryDestination, recoveryMode);
                result = await dispatch();
            }
            else
                throw err;
        }
        // A Hub 401 can follow mutation/persistence. Only IPC's pre-handler auth
        // signature proves no start; an unparseable response cannot authorize replay.
        const refusal = recordValue(result.parsed);
        if (result.status === 401 && !settingsReloaded
            && (!mutationDispatched || refusal['code'] === 'unauthorized' && refusal['error'] === 'Unauthorized')
            && (!feedbackRequest || recoveryDestination !== undefined)
            && this.reloadFromSettings(connection)) {
            connection = this.connectionSnapshot();
            await this.verifyReloadedHubMode(path, connection, opts, recoveryDestination, recoveryMode);
            result = await dispatch();
        }
        if (result.ok)
            return this.acceptResult(result, path);
        throw this.proxyError(result, path);
    }
    async verifyExpectedHubMode(connection, opts, discovery = false, expectedDestination, expectedMode = this.expectedHubMode ?? 'public') {
        // A proxy can restart on the same loopback URL with the same operator-supplied token. Verify every private
        // operation against the same immutable connection snapshot used for its payload. This prevents a concurrent
        // settings reload from moving the payload to an endpoint that the status probe never verified.
        const result = await this.callOnce('GET', '/proxy/status', undefined, opts, connection);
        if (!result.ok)
            throw discovery ? discoveryHttpError(result.status, result.parsed) : this.proxyError(result, '/proxy/status');
        const status = recordValue(this.acceptResult(result, '/proxy/status'));
        if (expectedDestination !== undefined && (status['hub_mode'] !== expectedMode
            || status['feedback_destination_id_format'] !== 'proxy-bound.v1'
            || status['feedback_destination_id'] !== expectedDestination))
            throw new Error('proxy_hub_destination_mismatch');
    }
    async verifyReloadedHubMode(path, connection, opts, expectedDestination, expectedMode) {
        if (expectedDestination !== undefined || path !== '/proxy/status' && this.expectedHubMode === 'private') {
            await this.verifyExpectedHubMode(connection, opts, isDiscoveryPath(path), expectedDestination, expectedMode);
        }
    }
    acceptResult(result, path) {
        if (path === '/proxy/status' && this.expectedHubMode === 'private') {
            const status = recordValue(result.parsed);
            if (status['hub_mode'] !== 'private')
                throw new Error('proxy_hub_mode_mismatch');
        }
        return result.parsed;
    }
    buildRequestSignal(callerSignal) {
        const defaultSignal = this.defaultSignalGetter?.();
        callerSignal?.throwIfAborted();
        defaultSignal?.throwIfAborted();
        const useDefaultTimeout = !callerSignal && this.defaultTimeoutMs > 0;
        const timeoutController = useDefaultTimeout ? new AbortController() : undefined;
        const timeoutTimer = timeoutController
            ? setTimeout(() => timeoutController.abort(new DOMException('proxy_request_timeout', 'TimeoutError')), this.defaultTimeoutMs)
            : undefined;
        timeoutTimer?.unref?.();
        const signals = [callerSignal, defaultSignal, timeoutController?.signal].filter((s) => s !== undefined);
        const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
        return {
            ...(signal ? { signal } : {}),
            dispose: () => { if (timeoutTimer !== undefined)
                clearTimeout(timeoutTimer); },
        };
    }
    async readCallResponse(res, path, signal, preserveHttpStatus) {
        try {
            return await res.json();
        }
        catch (error) {
            if (preserveHttpStatus || (!res.ok && !signal?.aborted))
                return undefined;
            if (!isDiscoveryPath(path) || signal?.aborted)
                throw error;
            throw new DiscoveryError('invalid_response', 502, false);
        }
    }
    async callOnce(method, path, body, opts, connection, preserveHttpStatus = false) {
        const { signal, dispose } = this.buildRequestSignal(opts.signal);
        const headers = { authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' };
        if (this.expectedHubMode)
            headers['x-evomap-expected-hub-mode'] = this.expectedHubMode;
        try {
            const res = await this.fetchFn(`${connection.baseUrl}${path}`, {
                method,
                headers,
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                ...(signal ? { signal } : {}),
            });
            const parsed = await this.readCallResponse(res, path, signal, preserveHttpStatus);
            return { ok: res.ok, status: res.status, parsed };
        }
        finally {
            dispose();
        }
    }
    connectionSnapshot() {
        return { baseUrl: this.baseUrl, token: this.token };
    }
    reloadFromSettings(failedConnection = this.connectionSnapshot()) {
        const next = this.reloadSettings?.();
        if (!next)
            return false;
        const nextBaseUrl = next.baseUrl.replace(/\/+$/, '');
        if (nextBaseUrl === failedConnection.baseUrl && next.token === failedConnection.token)
            return false;
        this.baseUrl = nextBaseUrl;
        this.token = next.token;
        return true;
    }
    bountyError(result, path) {
        if (path === '/bounty/prepare' && result.status === 404)
            return new hub.BountyConfirmationError(hub.BOUNTY_CONFIRMATION_REQUIRED);
        const error = this.proxyError(result, path);
        return error.message === hub.BOUNTY_CONFIRMATION_REQUIRED || error.message === 'bounty_verified_miss_required'
            ? new hub.BountyConfirmationError(error.message) : error;
    }
    proxyError(result, path) {
        if (isDiscoveryPath(path))
            return discoveryHttpError(result.status, result.parsed);
        const body = recordValue(result.parsed);
        if (path === '/conversation/distill' && result.status === 409 && body['code'] === hub.ATOMIC_DISTILL_SUBMISSION_CONFLICT) {
            return new ProxyDistillSubmissionConflictError();
        }
        if (path.startsWith('/recipe/')) {
            const value = body['code'] ?? body['error'];
            const code = typeof value === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(value) ? value : 'recipe_proxy_request_failed';
            const delay = body['retryAfterMs'];
            return new hub.RecipeExecutionError(code, result.status, typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 ? delay : undefined);
        }
        const message = typeof body['error'] === 'string' ? body['error'] : `evolver proxy ${result.status} ${path}`;
        return new ProxyHttpError(message, result.status, path);
    }
}
function parseBountyPreview(value, input, hubMode) {
    const preview = recordValue(value);
    const request = recordValue(preview['request']);
    const signals = request['signals'];
    if (preview['mode'] !== input.mode || preview['hubMode'] !== hubMode || request['question'] !== input.question
        || request['amount'] !== input.amount || request['query'] !== input.query
        || !Array.isArray(signals) || signals.length !== input.signals.length
        || input.signals.some((signal, index) => signals[index] !== signal))
        return undefined;
    return { mode: input.mode, hubMode, request: { question: input.question, amount: input.amount, signals: input.signals, ...(input.query ? { query: input.query } : {}) } };
}
function agentDirectoryBody(args) {
    return {
        ...(args.query ? { query: args.query } : {}),
        ...(args.signals && args.signals.length > 0 ? { signals: args.signals } : {}),
        ...(args.availability ? { availability: args.availability } : {}),
        ...(args.sort ? { sort: args.sort } : {}),
        ...(args.order ? { order: args.order } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.timeoutMs !== undefined ? { timeout_ms: args.timeoutMs } : {}),
    };
}
export function proxyClientFromEnv(env = process.env) {
    const expectedHubMode = expectedHubModeFromEnv(env);
    if (!expectedHubMode)
        return undefined;
    const token = env['EVOLVER_IPC_TOKEN']?.trim();
    if (!token)
        return proxyClientFromSettings(env, env === process.env, undefined, expectedHubMode);
    const baseUrl = proxyBaseUrlFromEnv(env);
    return baseUrl ? new EvolverProxyClient({ baseUrl, token, expectedHubMode }) : undefined;
}
export async function reachableProxyClientFromEnv(env = process.env, opts = {}) {
    const expectedHubMode = expectedHubModeFromEnv(env);
    if (!expectedHubMode)
        return undefined;
    const token = env['EVOLVER_IPC_TOKEN']?.trim();
    if (token) {
        const baseUrl = proxyBaseUrlFromEnv(env);
        return baseUrl ? new EvolverProxyClient({ baseUrl, token, expectedHubMode, ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}) }) : undefined;
    }
    const client = proxyClientFromSettings(env, env === process.env, opts.fetchFn, expectedHubMode);
    if (!client)
        return undefined;
    return await proxyClientReachable(client, opts.timeoutMs ?? 250) ? client : undefined;
}
function proxyClientFromSettings(env, allowDefaultHome, fetchFn, expectedHubMode = 'public') {
    const settings = readProxySettings(env, allowDefaultHome);
    return settings ? new EvolverProxyClient({
        ...settings,
        expectedHubMode,
        ...(fetchFn ? { fetchFn } : {}),
        reloadSettings: () => readProxySettings(env, allowDefaultHome),
    }) : undefined;
}
function expectedHubModeFromEnv(env) {
    const value = env['EVOMAP_HUB_MODE']?.trim().toLowerCase() || 'public';
    return value === 'public' || value === 'private' ? value : undefined;
}
function readProxySettings(env, allowDefaultHome) {
    const settingsPath = resolveProxySettingsPath(env, allowDefaultHome);
    if (!settingsPath)
        return undefined;
    try {
        if (!lstatSync(settingsPath).isFile())
            return undefined;
        const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
        const proxy = recordValue(recordValue(parsed)['proxy']);
        const baseUrl = typeof proxy['url'] === 'string' ? proxy['url'].trim() : '';
        const token = typeof proxy['token'] === 'string' ? proxy['token'].trim() : '';
        if (!baseUrl || !token || !isLoopbackHttpUrl(baseUrl))
            return undefined;
        return { baseUrl, token };
    }
    catch {
        return undefined;
    }
}
function resolveProxySettingsPath(env, allowDefaultHome) {
    const explicit = env['EVOLVER_PROXY_SETTINGS_FILE']?.trim();
    if (explicit)
        return explicit;
    const settingsDir = env['EVOLVER_SETTINGS_DIR']?.trim();
    if (settingsDir)
        return join(settingsDir, 'settings.json');
    const homeDir = env['HOME']?.trim() || (allowDefaultHome ? homedir() : '');
    return homeDir ? join(homeDir, '.evolver', 'settings.json') : undefined;
}
function isLoopbackHttpUrl(raw) {
    try {
        const url = new URL(raw);
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
            return false;
        if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/'))
            return false;
        const hostname = url.hostname.toLowerCase();
        return hostname === '127.0.0.1'
            || hostname === 'localhost'
            || hostname === '[::1]'
            || hostname === '::1';
    }
    catch {
        return false;
    }
}
function proxyBaseUrlFromEnv(env) {
    const explicitUrl = env['EVOLVER_PROXY_URL']?.trim();
    if (explicitUrl)
        return isLoopbackHttpUrl(explicitUrl) ? explicitUrl : undefined;
    const rawPort = env['EVOLVER_IPC_PORT']?.trim() || env['EVOMAP_PROXY_PORT']?.trim() || '19820';
    if (!/^\d+$/.test(rawPort))
        return undefined;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 0 || port > 65_535)
        return undefined;
    const baseUrl = `http://127.0.0.1:${port}`;
    return isLoopbackHttpUrl(baseUrl) ? baseUrl : undefined;
}
function recordValue(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function nativeLoopbackConnectionRefused(error, fetchFn, connection, path) {
    if (fetchFn !== globalFetch || !(error instanceof TypeError) || !isLoopbackHttpUrl(connection.baseUrl))
        return false;
    let target;
    try {
        target = new URL(`${connection.baseUrl}${path}`);
    }
    catch {
        return false;
    }
    const port = target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80;
    const hostname = target.hostname.toLowerCase();
    const addressMatches = (address) => typeof address === 'string'
        && (hostname === 'localhost' ? address === '127.0.0.1' || address === '::1'
            : address === (hostname === '[::1]' ? '::1' : hostname));
    const refused = (cause) => {
        if (!cause || typeof cause !== 'object')
            return false;
        const detail = cause;
        return detail.code === 'ECONNREFUSED' && detail.syscall === 'connect'
            && detail.port === port && addressMatches(detail.address);
    };
    const cause = error.cause;
    return cause instanceof AggregateError
        ? cause.errors.length > 0 && cause.errors.every(refused)
        : refused(cause);
}
async function proxyClientReachable(client, timeoutMs) {
    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    try {
        await client.status({ signal: controller.signal });
        return true;
    }
    catch (error) {
        if (error instanceof Error && error.message === 'proxy_hub_mode_mismatch')
            throw error;
        return false;
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
async function globalFetch(url, init) {
    return fetch(url, { ...init, redirect: 'error' });
}