import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { reference, mailbox, hub as hubNs, shadow as shadow_, assetstore, wire, util, verify, events, ops, algo } from '@evomap/evolver-core';
import { AuthError, HubClientError, HubUnreachableError, isHubAntiAbuseBlock, isTerminalHubRejectionStatus, terminalHubRejection } from '@evomap/evolver-adapter-public';
import { HUB_AUTH_FAILED, HUB_AUTH_STATUS_STATE_KEY, isSupersededHubAuthFailure, recordHubAuthFailure } from './hubAuthFailure.js';
import { SyncEngine, SYNC_INTERVALS } from '../sync/engine.js';
import { LifecycleManager } from '../lifecycle/manager.js';
import { DEFAULT_IPC_PORT } from './ipcConfig.js';
import { executeForceUpdate } from '../selfUpdate/executor.js';
import { reportPendingSelfUpdateLastUpdate, reportSelfUpdateLastUpdate } from '../selfUpdate/lastUpdate.js';
import { backfillProxyTraceUploads } from '../llm/traceBackfill.js';
import { invokeRecipeIpc, recipeIpcScope } from './recipeExecution.js';
import { createMailboxBountyBudgetStore, handleBountyRoute } from './bountyRoutes.js';
import { BountyConsent } from './bountyConsent.js';
import { hubAuthFailureHint } from './selectHub.js';
import { CollaborationFacade } from './collaborationFacade.js';
import { classifyDiscoveryUpstreamError } from './discoveryErrors.js';
import { LOCAL_RECALL_STALE_MS, LOCAL_RECALL_TIMEOUT_MS, MAX_OUTSTANDING_LOCAL_READS, recallFromLocalStore, rootEventReuseTallies } from './localRecall.js';
import { capsuleParentReference, PublishBindingLedger } from './publishBindingLedger.js';
import { recallContextOf } from './recallContext.js';
import { CURATION_IDLE_MS, CURATION_INTERVAL_MS, CURATION_POLL_MS, FAILED_QUEUE_INTERVAL_MS, runCurationTick, runFailedQueueTick } from './backgroundCuration.js';
import { curationStatus } from './curationAttempts.js';
import { PROXY_ADMISSION } from './curationAdmissions.js';
import { VerificationContextStore, curationContextOf, hasVerificationPlan, isCuratableDraft, isObservedCheckEvidence, recordObservedReuse } from './observedEvidence.js';
import { DistillOutcomeLog, distillOutcomeOf } from './distillMeasures.js';
import { isVerificationFailure, verificationFailure } from './verificationFailure.js';
import { HubTrialAllocations, hubTrialDelivery, runtimeEnvClass, withTrialAllocation } from './hubTrial.js';
import { PublishRecallVerifier, resolvePublishRecallConfig, } from './publishRecallVerifier.js';
const DEFAULT_PUBLISH_EXECUTION_VERIFY_TIMEOUT_MS = 30_000;
// A host-observed distillation carries the turn's diff (≤256 KiB) beside the conversation itself.
const MAX_DISTILL_BODY_BYTES = 512 * 1024;
export { DEFAULT_IPC_PORT };
// V1 local-proxy compatibility contract; independent of the V2 mailbox envelope schema.
const PROXY_PROTOCOL_VERSION = '0.1.0';
const PROXY_STATUS_SCHEMA_VERSION = 1;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_PROXY_TICK_ERROR_LENGTH = 2_000;
// A curation pass that cannot read or write the reuse retry checkpoint stops before it curates anything.
const REUSE_RETRY_CHECKPOINT_UNAVAILABLE = 'reuse_quarantine_retry_checkpoint_unavailable';
const MAX_HEARTBEAT_TICK_ERROR_LENGTH = 1_000;
const MAX_EPHEMERAL_IPC_LISTEN_ATTEMPTS = 5;
const DEFAULT_ASSET_SEARCH_CACHE_TTL_MS = 30_000;
const DEFAULT_ASSET_SEARCH_CACHE_MAX = 256;
const DEFAULT_ASSET_SEARCH_STALE_GRACE_MS = 5 * 60_000;
const MAX_ASSET_SUBMIT_ITEMS = 50;
const MAX_PUBLISH_PARENT_VERSIONS = 32;
const MAX_PUBLISH_SCOPE_SOURCES = 32;
const MAX_LEGACY_SCOPE_SCAN = 1000;
const DECISION_LOCAL_RECALL_LIMIT = 3;
const ASYNC_ASSET_SUBMIT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ASYNC_ASSET_SUBMIT_PREFIX = 'async_asset_submit:';
const OUTBOUND_HUB_MODE_FIELD = '__evolver_hub_mode';
const SYNC_ASSET_SUBMIT_PREFIX = 'sync_asset_submit:';
const SYNC_ASSET_SUBMIT_TYPE_RANK = {
    Gene: 0,
    Capsule: 1,
    EvolutionEvent: 2,
    AntiGene: 3,
};
const SYNC_ASSET_SUBMIT_SCOPE_STATE_KEY = 'sync_asset_submit:idempotency_scope:v1';
const SYNC_ASSET_SUBMIT_DIRECT_RETRY_GRACE_MS = 30_000;
const DEFAULT_SYNC_ASSET_SUBMIT_RESPONSE_TIMEOUT_MS = 15_000;
const HUB_AUTH_FAILURE_WARNING = 'Hub credential was revoked or rejected; only explicit local fallback is available.';
export function resolveHubAuthFailurePolicy(env = process.env) {
    const configured = env['EVOLVER_HUB_AUTH_FAILURE_POLICY']?.trim().toLowerCase();
    if (!configured)
        return 'deny';
    if (configured === 'deny' || configured === 'warn')
        return configured;
    throw new Error('EVOLVER_HUB_AUTH_FAILURE_POLICY must be deny or warn');
}
function withSynchronousPublishStatus(value, publishStatus) {
    const body = isRecordValue(value) ? { ...value } : { receipt: value };
    return { ...body, publish_status: publishStatus, queued: false };
}
function legacySynchronousResultStatus(result) {
    if (result.ok)
        return 'accepted';
    // 202 表示兼容层已持久化但尚未完成；校验或终态/传输失败即使在 mailbox
    // 中保留可重试意图，聚合仍归类为 failed。
    return result.statusCode === 202 || result.error === 'publish_pending' ? 'pending' : 'failed';
}
function summarizeLegacySynchronousResults(results) {
    const statuses = new Set(results.map(legacySynchronousResultStatus));
    // publish_status 表示聚合终态，而 queued 独立表示是否仍有 durable mailbox 工作。
    // 因此 pending+failed 必须是 failed/true：不能掩盖失败，也不能谎报没有排队。
    if (statuses.has('failed') || statuses.size === 0)
        return { publishStatus: 'failed', queued: statuses.has('pending') };
    if (statuses.has('pending'))
        return { publishStatus: 'pending', queued: true };
    return { publishStatus: 'accepted', queued: false };
}
class OutboundHubModeMismatchError extends Error {
    retryable = true;
    retryAfterMs = 1_000;
    constructor(expected, actual) {
        super(`asset_submit hub mode mismatch: queued for ${expected}, running in ${actual}`);
        this.name = 'OutboundHubModeMismatchError';
    }
}
/**
 * ProxyDaemon(M6-4) 装配层: 把 core(MailboxStore/Dispatcher/MailboxDaemon/IpcServer) +
 * HubBindings(M6-1) + SyncEngine(M6-2) + LifecycleManager(M6-3) 拼成系统级 proxy.
 * 职责分工(避免双 claim): MailboxDaemon 只 pump 'core'(本地确定性); proxy 出站归 SyncEngine.syncOutbound;
 * inbound 由 SyncEngine.syncInbound 从 hub 拉; agent 消息留给 runtime 经 IPC claim.
 */
export class ProxyDaemon {
    deps;
    store;
    dispatcher;
    daemon;
    sync;
    lifecycle;
    assetStore;
    localReuseTallies;
    localRecallTimeoutMs;
    localRecallStartedAt;
    localReadsOutstanding = 0;
    localRecallCleanup = new Set();
    benchmark;
    sourceProvenance;
    sourceReview;
    referenceStore;
    remoteAssetById;
    reuseResultReporter;
    trialControlReporter;
    reviewSubmitter;
    reviewHistory;
    reuseNegativeStreaks = new Map();
    reuseAutoQuarantineSeenTasks = new Set();
    pendingRealtimeQuarantines = new Map();
    pendingAuditQuarantines = new Map();
    auditUnobserved = new Map();
    deferredReuseEvidence = new Map();
    bufferedReuseEvidence = new Map();
    bufferedAuditChanges = [];
    reuseRetryCheckpoint;
    reuseRetryCheckpointObserved = false;
    reuseRetryCheckpointUnavailable = false;
    deliveredReviewAssets = new Map();
    validator;
    atp;
    bountyBudget;
    bountyConsent = new BountyConsent();
    collaborationFacade;
    publishRecallVerifier;
    proxyHandler;
    hub;
    recipeGovernance;
    recipeComposeStarted = new Set();
    ipc;
    now;
    random;
    assetSearchCacheTtlMs;
    assetSearchCacheMax;
    assetSearchStaleGraceMs;
    assetSubmitResponseTimeoutMs;
    hubAuthFailurePolicy;
    synchronousAssetSubmitScope;
    publishBindingLedger;
    shadowMode;
    assetSearchCache = new Map();
    assetSearchInflight = new Map();
    synchronousAssetSubmitInflight = new Map();
    assetSearchCooldownUntil = 0;
    nextHeartbeatAt;
    heartbeatFailures = 0;
    heartbeatGeneration = 0;
    /** Resolver for an in-flight runner sleep(); set while sleeping, called to wake early on poke. */
    wakeRunnerResolve;
    /** A poke that arrived between ticks (no sleep in flight) parks the wake here so it is not lost. */
    wakeRunnerPending = false;
    started = false;
    verificationContexts;
    distillOutcomes;
    hubTrials;
    lastRouteAt = 0;
    curationTimer;
    lastCurationAt = 0;
    curationRunning = false;
    curationInFlight;
    lastFailedQueueAt = 0;
    failedQueueInFlight;
    /** Why each curation queue's last due pass did not finish, for /proxy/status; see CurationStatus.publish_pass_error. */
    curationPassErrors = {};
    tickInFlight;
    feedbackRecovery;
    lifecycleArmed = false;
    lastTickAt;
    runtimeProcessIdentity = util.readFileLockProcessStartIdentity(process.pid);
    nextTickDueAt;
    consecutiveTickFailures = 0;
    storeClosed = false;
    forceUpdateTriggerInFlight = false;
    forceUpdateLastTriggeredAt;
    forceUpdateLastTriggeredKey;
    pendingForceUpdateDirective;
    forceUpdateTimer;
    scheduledForceUpdateKey;
    traceBackfillDraining = false;
    loopWakeHandler;
    /** 守护进程停止时取消宿主验证。 */
    publishAbortController = new AbortController();
    constructor(deps) {
        this.deps = deps;
        const recipeDirectory = resolve(deps.recipeExecutionDirectory ?? hubNs.recipeStateDirectory());
        let governance;
        // Recipe state can be unavailable under a systemd user namespace. Check it
        // at the Recipe IPC boundary so unrelated Proxy services can still start.
        this.recipeGovernance = () => governance ??= new hubNs.RecipeExecutionGovernance(recipeDirectory);
        this.benchmark = assetstore.benchmarkContext(deps.benchmarkId ?? process.env['EVOLVER_BENCHMARK_ID']);
        this.now = deps.now ?? (() => Date.now());
        this.random = deps.random ?? Math.random;
        this.assetSearchCacheTtlMs = positiveIntegerOr(deps.assetSearchCacheTtlMs, DEFAULT_ASSET_SEARCH_CACHE_TTL_MS);
        this.assetSearchCacheMax = positiveIntegerOr(deps.assetSearchCacheMax, DEFAULT_ASSET_SEARCH_CACHE_MAX);
        this.assetSearchStaleGraceMs = positiveIntegerOr(deps.assetSearchStaleGraceMs, DEFAULT_ASSET_SEARCH_STALE_GRACE_MS);
        this.hubAuthFailurePolicy = deps.hubAuthFailurePolicy ?? 'deny';
        this.assetSubmitResponseTimeoutMs = positiveIntegerOr(deps.assetSubmitResponseTimeoutMs, DEFAULT_SYNC_ASSET_SUBMIT_RESPONSE_TIMEOUT_MS);
        if (!deps.store && !deps.storePath)
            throw new Error('ProxyDaemon: 需 store 或 storePath 之一');
        const shadow = deps.shadowMode === 'shadow';
        this.shadowMode = shadow;
        if (shadow && !deps.shadowSink)
            throw new Error('ProxyDaemon: shadow 模式需 shadowSink');
        // M8 shadow 装配: 在边界包 decorator, 下游 makeHubBindings/Dispatcher/SyncEngine/MailboxDaemon 零改.
        this.store = deps.store
            ?? (shadow ? new shadow_.ShadowMailboxStore({ path: deps.storePath }, deps.shadowSink, 'shadow') : new mailbox.MailboxStore({ path: deps.storePath }));
        const existingSynchronousAssetSubmitScope = this.store.getState(SYNC_ASSET_SUBMIT_SCOPE_STATE_KEY);
        this.synchronousAssetSubmitScope = existingSynchronousAssetSubmitScope ?? randomUUID();
        if (!existingSynchronousAssetSubmitScope) {
            this.store.setState(SYNC_ASSET_SUBMIT_SCOPE_STATE_KEY, this.synchronousAssetSubmitScope);
        }
        this.publishBindingLedger = new PublishBindingLedger(this.store, JSON.stringify([
            this.synchronousAssetSubmitScope, deps.runtimeNamespace ?? 'default', deps.hubMode ?? 'public',
            // 保留既有 enforce 域；shadow 签发记录不能在切换模式后成为真实发布授权。
            ...(shadow ? ['shadow'] : []),
        ]));
        const assetStoreDir = deps.assetStoreDir ?? (deps.storePath ? join(dirname(deps.storePath), 'assets') : undefined);
        this.assetStore = deps.assetStore ?? (assetStoreDir ? new assetstore.LocalJsonlProvider(assetStoreDir) : undefined);
        this.localReuseTallies = deps.localReuseTallies ?? rootEventReuseTallies();
        this.localRecallTimeoutMs = deps.localRecallTimeoutMs ?? LOCAL_RECALL_TIMEOUT_MS;
        this.sourceProvenance = deps.sourceProvenance ?? (this.assetStore instanceof assetstore.LocalJsonlProvider
            ? new assetstore.ProvenanceStore(this.assetStore.baseDir) : undefined);
        this.sourceReview = deps.sourceReview ?? (this.assetStore instanceof assetstore.LocalJsonlProvider
            ? new assetstore.ReviewLedger(this.assetStore.baseDir) : undefined);
        this.restoreReuseRetries();
        this.verificationContexts = this.assetStore instanceof assetstore.LocalJsonlProvider
            ? new VerificationContextStore(this.assetStore.baseDir) : undefined;
        this.distillOutcomes = this.assetStore instanceof assetstore.LocalJsonlProvider
            ? new DistillOutcomeLog(this.assetStore.baseDir) : undefined;
        this.hubTrials = this.assetStore instanceof assetstore.LocalJsonlProvider
            ? new HubTrialAllocations(this.assetStore.baseDir) : undefined;
        const referenceBase = assetStoreDir ?? deps.assetStore?.baseDir;
        this.referenceStore = referenceBase ? new reference.ReferenceStore(join(referenceBase, 'references')) : undefined;
        this.referenceStore?.search({ max_assets: 1 });
        this.atp = deps.atp;
        this.bountyBudget = new hubNs.BountyBudgetGuard(deps.bountyBudget ?? hubNs.resolveBountyBudgetConfig(deps.publishSanitizeEnv ?? process.env), createMailboxBountyBudgetStore(this.store, deps.runtimeNamespace ?? 'default'));
        const hubToUse = shadow ? shadow_.shadowHubCapability(deps.hub, deps.shadowSink, 'shadow') : deps.hub;
        this.hub = hubToUse;
        const hubBindings = hubNs.makeHubBindings(hubToUse, {
            referenceScope: this.referenceStore?.scope,
            ...(deps.publishSanitizeEnv ? { sanitize: { env: deps.publishSanitizeEnv } } : {}),
            verifyPublishBinding: (bundle, receipt) => { this.publishBindingLedger.verify(bundle, receipt); },
            verifyPublishScope: async (bundle) => {
                const reason = await this.publicationScopeError(bundle);
                if (!reason)
                    return;
                const terminal = reason === 'project_bound_asset';
                throw new hubNs.PublishRejectedError(reason, terminal, undefined, undefined, !terminal);
            },
        });
        const hubProxyHandler = hubBindings.asProxyHandler();
        // Hub 接受是"本节点已发布这份 Gene"的唯一事实来源，出站与同步提交都走这一个出口。
        this.proxyHandler = async (envelope) => {
            const result = await hubProxyHandler(envelope);
            this.recordPublishedParents(envelope, result);
            return result;
        };
        const proxyHandler = this.proxyHandler;
        const syncProxyHandler = (envelope) => this.handleHubModeBoundOutbound(envelope);
        const assetByIdSource = isAssetByIdFetcher(deps.hub) ? deps.hub : (isAssetByIdFetcher(hubToUse) ? hubToUse : undefined);
        // The hub is the authority on what it holds. A delivery bound to the
        // requested id is handed on even when its body no longer hashes to that id:
        // roughly a fifth of promoted assets are in that state, one of them saying
        // so in its own payload (`payload_backfill_reason:
        // hub_synthesized_from_outcome_fallback`), and refusing them client-side
        // turned a hub data-integrity fault into "not retrievable" at the caller.
        // The hub's own refusals — a row for a different asset, a revoked one —
        // still stand, because those are the hub refusing, not us second-guessing.
        this.remoteAssetById = assetByIdSource
            ? async (assetId, options) => assetByIdSource.fetchAssetById(assetId, { allowUnverifiedExactIdentity: true, ...options })
            : undefined;
        const publishRecallConfig = resolvePublishRecallConfig();
        this.publishRecallVerifier = deps.publishRecallVerifier ?? new PublishRecallVerifier({
            store: this.store,
            ...(!shadow && assetByIdSource
                ? { fetchAssetById: (assetId) => assetByIdSource.fetchAssetById(assetId) }
                : {}),
            config: shadow ? { ...publishRecallConfig, enabled: false } : publishRecallConfig,
            now: this.now,
            random: this.random,
            stateKey: `publish_recall_verifier:${deps.runtimeNamespace ?? 'default'}:v1`,
        });
        this.reuseResultReporter = isReuseResultReporter(hubToUse)
            ? hubToUse
            : (!shadow && isReuseResultReporter(deps.hub) ? deps.hub : undefined);
        this.trialControlReporter = isTrialControlReporter(hubToUse)
            ? hubToUse
            : (!shadow && isTrialControlReporter(deps.hub) ? deps.hub : undefined);
        ({ reviewSubmitter: this.reviewSubmitter, reviewHistory: this.reviewHistory } = initReviewSubsystem(deps.hub, hubToUse, this.assetStore, assetStoreDir, shadow, this.now));
        // validate() makes a LIVE POST /a2a/validate to the real hub (content-safety scan over the asset
        // bundle) — it is the dry-run for a publish that shadow suppresses, so it is disabled under shadow
        // like recordReuseResult and degrades to { valid:false, reason:'validate_not_configured' }.
        this.validator = isValidator(hubToUse)
            ? hubToUse
            : (!shadow && isValidator(deps.hub) ? deps.hub : undefined);
        // proxy handler 装进 Dispatcher 仅供完整性; daemon 只 pump core, 实际出站走 SyncEngine.
        this.dispatcher = new mailbox.Dispatcher({
            store: this.store,
            handlers: { core: (e) => this.handleCore(e), proxy: proxyHandler, agent: () => ({}) },
            now: this.now,
        });
        this.daemon = new mailbox.MailboxDaemon({
            store: this.store, dispatcher: this.dispatcher, now: this.now,
            pumpHandlers: ['core'], // proxy 出站归 SyncEngine, 不在此双 claim
            ...(deps.lockPath ? { lockPath: deps.lockPath } : {}),
        });
        this.collaborationFacade = new CollaborationFacade({
            store: this.store,
            hub: hubToUse,
            now: this.now,
            notifyOutbound: () => this.notifyNewOutbound(),
            ...(deps.runtimeNamespace ? { runtimeNamespace: deps.runtimeNamespace } : {}),
            ...(deps.collaborationOperationTimeoutMs !== undefined ? { operationTimeoutMs: deps.collaborationOperationTimeoutMs } : {}),
        });
        this.sync = new SyncEngine({
            store: this.store, hub: hubToUse, proxyHandler: syncProxyHandler, now: this.now,
            ...(this.referenceStore ? { referenceStore: this.referenceStore } : {}),
            ...(deps.runtimeNamespace ? { runtimeNamespace: deps.runtimeNamespace } : {}),
            onOutboundSucceeded: (envelope, result) => {
                this.collaborationFacade.handleOutboundSucceeded(envelope, result);
                let shouldObserve = true;
                try {
                    const cached = this.cacheSynchronousAssetSubmitSuccess(envelope, result);
                    if (cached === false)
                        shouldObserve = false;
                }
                catch { /* best-effort */ }
                // Observability must never turn a Hub-accepted publish into a failed/retried economic action.
                if (shouldObserve) {
                    try {
                        this.publishRecallVerifier.observeAcceptedPublish(envelope, result);
                    }
                    catch { /* best-effort */ }
                }
                // Recipe is the preferred public artifact. Failure here must not retry the already-accepted asset publish.
                this.composeRecipeAfterAcceptedSubmit(envelope);
            },
            onOutboundTerminal: (envelope, error) => {
                this.collaborationFacade.handleOutboundTerminal(envelope, error);
                this.recordFailedParents(envelope);
                try {
                    this.cacheSynchronousAssetSubmitTerminal(envelope, error);
                }
                catch { /* best-effort */ }
            },
            acceptedOutcomeKey: (envelope) => !shadow && isSynchronousAssetSubmitEnvelope(envelope)
                ? synchronousAssetSubmitAcceptanceKey(envelope.idempotencyKey)
                : undefined,
            terminalOutcome: (envelope, error) => {
                if (shadow || !isSynchronousAssetSubmitEnvelope(envelope))
                    return undefined;
                const failure = mapSynchronousPublishFailure(error);
                return {
                    key: synchronousAssetSubmitOutcomeKey(envelope.idempotencyKey),
                    result: { kind: 'failed', ...failure },
                };
            },
            normalizeInboundEnvelope: (envelope) => this.collaborationFacade.normalizeInboundEnvelope(envelope),
            ...(deps.traceBackfill ? { onOutboundFlushed: () => { this.drainProxyTraceBackfill(); } } : {}),
        });
        this.lifecycle = new LifecycleManager({
            store: this.store, auth: hubToUse.auth, hello: deps.hello, heartbeat: deps.heartbeat, now: this.now,
            ...(deps.currentNodeId ? { currentNodeId: deps.currentNodeId } : {}),
            ...(deps.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: deps.heartbeatIntervalMs } : {}),
            ...(deps.evolverVersion ? { evolverVersion: deps.evolverVersion } : {}),
            ...(deps.helloMode ? { helloMode: deps.helloMode } : {}),
            onForceUpdateDirective: (directive, source) => { this.triggerForceUpdateFromHeartbeat(directive, source); },
        });
        this.nextHeartbeatAt = this.now();
    }
    /**
     * core handler(确定性, 不经 agent): 目前只接 force_update(#108). 其他 core 类型(asset_publish_result/
     * feature_flag_update)仍由 Material/上层处理, 这里 no-op 标完成. force_update 仅当装配了 selfUpdate 才执行;
     * 否则只标完成(不下载/不重启 — 默认 OFF 风险闸). 永不抛: 失败转结构化 telemetry, daemon 续跑旧版本.
     */
    async handleCore(e) {
        if (e.type !== 'force_update')
            return {};
        if (!this.deps.selfUpdate)
            return { ok: false, reason: 'self_update_not_configured' };
        const directive = (e.payload ?? {});
        return this.executeAndReportForceUpdate(directive);
    }
    recordTickError(phase, err) {
        const authLike = isAuthLikeError(err);
        // #314: surface the actionable hint on an auth failure, keyed off the hub error code so it is not silent and
        // not misdirected (a2a_auth_required => private hub; other auth error => credential problem).
        const hint = authLike ? hubAuthFailureHint(process.env, errorMessage(err)) : '';
        const message = safeDaemonMessage(`${phase}_tick: ${errorMessage(err)}${hint ? `. ${hint}` : ''}`, MAX_PROXY_TICK_ERROR_LENGTH);
        try {
            if (authLike)
                recordHubAuthFailure(this.store, err, message);
            else
                this.store.setState('sync:last_error', message);
        }
        catch {
            // Telemetry write failures must not break tick phase isolation.
        }
        return message;
    }
    /** 启动: 锁 + IPC 监听 + 初次 hello. 返回 IPC 端口. */
    async start() {
        if (this.started)
            throw new Error('ProxyDaemon 已启动');
        this.assertRequiredPublishPolicy();
        if (this.publishAbortController.signal.aborted)
            this.publishAbortController = new AbortController();
        try {
            this.daemon.start();
            this.ipc = new mailbox.MailboxIpcServer({
                store: this.store, token: this.deps.ipcToken,
                runtimeNamespace: this.deps.runtimeNamespace ?? 'default',
                ...(this.deps.ipcHost ? { host: this.deps.ipcHost } : {}), now: this.now,
                onSend: (env, result) => {
                    if (result.stored && env.handler === 'proxy')
                        this.notifyNewOutbound();
                },
                beforeSend: (envelope) => {
                    if (envelope.type !== 'asset_submit')
                        return;
                    const { assets, publishReceipt } = hubNs.splitAssetSubmitPayload(envelope.payload);
                    this.publishBindingLedger.verify(assets, publishReceipt);
                },
                ...(this.deps.onIpcAuthFailure ? { onAuthFailure: this.deps.onIpcAuthFailure } : {}),
                routeBodyLimits: { ...hubNs.recipeIpcBodyLimits, 'POST /conversation/distill': MAX_DISTILL_BODY_BYTES },
                extraRoutes: [(ctx) => this.asRequestClient(ctx, () => reference.withReferenceScope(this.referenceStore?.scope, () => this.handleProxyRoute(ctx)))],
            });
            const port = await this.listenIpc(this.ipc);
            try {
                this.deps.onIpcListen?.(port);
            }
            catch { /* local discovery publishing must not block daemon startup */ }
            await this.lifecycle.doHello();
            if (this.lifecycle.isTerminal)
                this.nextHeartbeatAt = Number.POSITIVE_INFINITY;
            this.lifecycleArmed = true;
            this.drainProxyTraceBackfill();
            try {
                this.publishRecallVerifier.start();
            }
            catch { /* verifier availability must not block proxy startup */ }
            this.started = true;
            this.scheduleCuration();
            return port;
        }
        catch (err) {
            await this.closeIpcBestEffort();
            try {
                await this.daemon.stop();
            }
            catch { /* best-effort cleanup */ }
            try {
                this.closeStoreOnce();
            }
            catch { /* best-effort cleanup */ }
            this.started = false;
            this.lifecycleArmed = false;
            throw err;
        }
    }
    scheduleCuration() {
        if (!this.assetStore || !this.sourceReview || !this.verificationContexts)
            return;
        this.lastCurationAt = this.now();
        this.lastFailedQueueAt = this.lastCurationAt;
        this.curationTimer = setInterval(() => {
            void this.curateWhenIdle();
            void this.curateFailedQueueWhenIdle();
        }, CURATION_POLL_MS);
        this.curationTimer.unref?.();
    }
    curateWhenIdle() {
        const now = this.now();
        if (!this.started || this.curationRunning || now - this.lastRouteAt < CURATION_IDLE_MS || now - this.lastCurationAt < CURATION_INTERVAL_MS) {
            return this.curationInFlight ?? Promise.resolve();
        }
        if (!this.assetStore || !this.sourceReview || !this.verificationContexts)
            return Promise.resolve();
        if (!this.reuseRetryCheckpointReadable()) {
            this.holdCurationPass('publish', REUSE_RETRY_CHECKPOINT_UNAVAILABLE);
            return Promise.resolve();
        }
        this.curationRunning = true;
        this.lastCurationAt = now;
        const run = this.executeCurationPass().finally(() => {
            this.curationRunning = false;
            if (this.curationInFlight === run)
                this.curationInFlight = undefined;
        });
        this.curationInFlight = run;
        return run;
    }
    /** The failed queue runs beside the publish queue, never behind it: one slow rerun cannot hold the next publication. */
    curateFailedQueueWhenIdle() {
        const now = this.now();
        if (!this.started || this.failedQueueInFlight || now - this.lastRouteAt < CURATION_IDLE_MS || now - this.lastFailedQueueAt < FAILED_QUEUE_INTERVAL_MS) {
            return this.failedQueueInFlight ?? Promise.resolve();
        }
        if (!this.assetStore || !this.sourceReview || !this.verificationContexts)
            return Promise.resolve();
        if (!this.reuseRetryCheckpointReadable()) {
            this.holdCurationPass('failed', REUSE_RETRY_CHECKPOINT_UNAVAILABLE);
            return Promise.resolve();
        }
        this.lastFailedQueueAt = now;
        const run = this.executeFailedQueuePass().finally(() => {
            if (this.failedQueueInFlight === run)
                this.failedQueueInFlight = undefined;
        });
        this.failedQueueInFlight = run;
        return run;
    }
    async executeFailedQueuePass() {
        try {
            const { hasSuccessfulReuse, hasPendingReuseHold } = this.curationReuseOptions(new Map());
            await runFailedQueueTick({ ...this.curationDeps(), hasSuccessfulReuse, hasPendingReuseHold });
            delete this.curationPassErrors.failed;
        }
        catch (err) {
            this.failCurationPass('failed', err);
        }
    }
    /**
     * Keep why a due pass of this queue held its Genes or stopped short until that queue's next pass finishes. The tick
     * error alone is not enough: the next successful Hub sync or lifecycle hello/heartbeat clears sync:last_error, so a
     * reason written once per curation interval was gone from /proxy/status within about a minute.
     */
    holdCurationPass(queue, reason) {
        try {
            this.curationPassErrors[queue] = { reason: safeDaemonMessage(reason, MAX_PROXY_TICK_ERROR_LENGTH), at: new Date(this.now()).toISOString() };
        }
        catch {
            // Diagnostics must not break the pass, like the tick error write.
        }
    }
    failCurationPass(queue, err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.recordTickError('core', error);
        this.holdCurationPass(queue, errorMessage(error));
    }
    curationDeps() {
        return {
            store: this.assetStore,
            review: this.sourceReview,
            contexts: this.verificationContexts,
            verifierForRoot: this.deps.publishVerifierForRoot,
            verify: (body, verifier, planDigest, timeoutMs) => verificationAfterPreflight(verifier, body, timeoutMs, [this.publishAbortController.signal], this.publishBindingLedger.runtimeDomain, undefined, planDigest),
            enqueue: (body, verified, planDigest, commit, expectedGeneAssetId) => this.enqueueVerifiedDistillation(body, verified, planDigest, commit, expectedGeneAssetId),
            submitCandidate: (geneAssetId, draftCapsuleAssetId, commit) => this.enqueueDraftCandidate(geneAssetId, draftCapsuleAssetId, commit),
            now: () => new Date(this.now()),
            deliveryStateOf: (envelopeId) => this.store.getStatus(envelopeId),
            publishMode: () => this.publishMode(),
            readReuseSummary: () => ops.summarizeReuseOutcomesAsync(new events.Ingestor({ path: events.rootEventsPath() }).readAllStrict()),
        };
    }
    async executeCurationPass() {
        try {
            const review = this.sourceReview;
            if (!this.updateReuseRetryCheckpoint(() => { })) {
                this.holdCurationPass('publish', REUSE_RETRY_CHECKPOINT_UNAVAILABLE);
                return;
            }
            const superseded = this.retryPendingReuseQuarantines(review, this.retryDeferredReuseEvidence());
            if (!this.reuseRetryCheckpointReadable()) {
                this.holdCurationPass('publish', REUSE_RETRY_CHECKPOINT_UNAVAILABLE);
                return;
            }
            const report = await runCurationTick({ ...this.curationDeps(), ...this.curationReuseOptions(superseded) });
            if (report.quarantineIncomplete) {
                const cause = report.quarantineIncompleteCause ? `: ${report.quarantineIncompleteCause}` : '';
                this.failCurationPass('publish', new Error(`reuse_quarantine_curation_incomplete${cause}`));
            }
            else {
                delete this.curationPassErrors.publish;
            }
        }
        catch (err) {
            this.failCurationPass('publish', err);
        }
    }
    curationReuseOptions(superseded) {
        const audits = new Map(this.pendingAuditQuarantines);
        const realtime = new Map(this.pendingRealtimeQuarantines);
        const overlays = new Map(this.auditUnobserved);
        const ignored = new Set();
        const staged = new Set();
        const sameObservation = (assetId) => isDeepStrictEqual(this.pendingAuditQuarantines.get(assetId), audits.get(assetId))
            && isDeepStrictEqual(this.pendingRealtimeQuarantines.get(assetId), realtime.get(assetId))
            && this.auditUnobserved.get(assetId) === overlays.get(assetId);
        const settle = (assetId) => this.clearPendingAuditQuarantine(assetId, audits.get(assetId), overlays.get(assetId));
        return {
            hasSuccessfulReuse: (assetId) => this.store.getState(reuseSuccessStateKey(assetId)) === '1',
            hasPendingReuseHold: (assetId) => {
                if (!this.reuseRetryCheckpointReadable())
                    return true;
                const audit = this.pendingAuditQuarantines.get(assetId);
                return this.hasAuditObservationHold(assetId) || this.pendingRealtimeQuarantines.has(assetId)
                    || (audit !== undefined && !isDeepStrictEqual(audit, superseded.get(assetId)))
                    || this.hasDeferredReuse(assetId);
            },
            supersededAuditReason: (assetId, observation) => this.supersededAuditReason(assetId, observation),
            commitReuseQuarantine: (assetId, previous, reason, append) => {
                const revision = randomUUID();
                const attempt = { previous, reason, source: 'audit', revision };
                let stagedCurrent = false;
                const stored = this.updateReuseRetryCheckpoint(() => {
                    stagedCurrent = sameObservation(assetId) && !this.reuseQuarantineBlocked(assetId);
                    if (stagedCurrent) {
                        // The staged attempt now holds this asset for the ledger observation that succeeded.
                        this.pendingAuditQuarantines.set(assetId, attempt);
                        this.auditUnobserved.delete(assetId);
                    }
                });
                if (stored && !stagedCurrent)
                    ignored.add(assetId);
                if (!stored || !stagedCurrent)
                    throw new Error('reuse_quarantine_authority_changed');
                staged.add(assetId);
                audits.set(assetId, attempt);
                overlays.delete(assetId);
                return this.appendAuthorizedReuseQuarantine(assetId, () => sameObservation(assetId), () => append(revision));
            },
            onQuarantineFailed: (assetId, attempt) => {
                if (!ignored.has(assetId) && !staged.has(assetId))
                    this.rememberAuditQuarantine(assetId, attempt, () => sameObservation(assetId));
            },
            onQuarantineObservationFailed: (assetId) => {
                const revision = randomUUID();
                this.recordAuditCheckpointChange(assetId, true, () => {
                    if (sameObservation(assetId))
                        this.auditUnobserved.set(assetId, revision);
                });
            },
            onQuarantineSettled: (assetId) => this.clearAuditObservationHold(assetId, overlays.get(assetId)),
            onQuarantined: settle,
            onSuccessfulReuse: settle,
        };
    }
    async publicationScopeError(bundle) {
        if (hubNs.containsProjectBoundGene(bundle))
            return 'project_bound_asset';
        const store = this.assetStore;
        // A mailbox-only daemon has no local parent index. Explicit marks above always apply.
        if (!store)
            return undefined;
        try {
            for (const id of publicationParentIds(bundle)) {
                if (/^sha256:[a-f0-9]{64}$/.test(id)) {
                    if (bundle.some((asset) => asset['type'] === 'Gene' && asset['asset_id'] === id))
                        continue;
                    const parent = await store.get(id);
                    if (parent?.type === 'Gene' && hubNs.isProjectBoundGene(parent))
                        return 'project_bound_asset';
                    continue;
                }
                const error = await logicalParentScopeError(store, id);
                if (error)
                    return error;
            }
        }
        catch {
            return 'project_scope_unavailable';
        }
        return undefined;
    }
    assertRequiredPublishPolicy() {
        if (!this.deps.requirePublishPolicy)
            return;
        if (!(this.assetStore instanceof assetstore.LocalJsonlProvider))
            throw new assetstore.PublishPolicyRequirementError('policy store unavailable');
        assetstore.assertPublishPolicyManual(this.assetStore.baseDir);
    }
    publishMode() {
        if (this.deps.requirePublishPolicy)
            return 'manual';
        return this.assetStore instanceof assetstore.LocalJsonlProvider ? assetstore.readPublishPolicy(this.assetStore.baseDir).mode : 'auto';
    }
    async enqueueVerifiedDistillation(body, verifiedExecution, validationPlanDigest, commit, expectedGeneAssetId) {
        if (this.hubAuthFailed())
            return { queued: false, reason: 'hub_auth_failed' };
        const signal = this.publishAbortController.signal;
        const distill = await hubNs.distillConversation(body, {
            persist: true,
            store: this.assetStore,
            verifiedExecution,
            validationPlanDigest,
            expectedGeneAssetId,
            // Distillation verifies the receipt before persistence; only the final review fence may register it.
            registerPublishReceipt: (receipt, bundle) => hubNs.assertPublishBindingReceipt(bundle, receipt, this.publishBindingLedger.runtimeDigest),
            authorizeAtomicPublishReceipt: (receipt, bundle) => this.publishBindingLedger.stageAtomic(receipt, bundle),
            recoverAtomicPublishReceipt: (bundle, verified) => this.publishBindingLedger.recoverAtomic(bundle, verified),
            publishSignal: signal,
            ...(this.deps.publishSanitizeEnv ? { publishSanitizeEnv: this.deps.publishSanitizeEnv } : {}),
        });
        if (!distill.ok)
            return { queued: false, reason: distill.reason ?? 'distill_failed' };
        if (distill.publishable !== true || !distill.event || !distill.publish_receipt)
            return { queued: false, reason: 'publish_binding_missing' };
        if (signal.aborted)
            return { queued: false, reason: 'publish_binding_aborted' };
        const envelope = this.distillPublicationEnvelope(body, distill, this.now());
        const receipt = distill.publish_receipt;
        const outcome = commit(() => this.store.sendWithState(envelope, () => this.registerDistillPublication(envelope, receipt)).stored);
        // The envelope id is the Capsule's, so a refused insert means this very publication is already in the mailbox.
        if (outcome === 'not_stored')
            return { queued: false, reason: 'already_queued' };
        if (outcome !== 'stored')
            return { queued: false, reason: outcome };
        if (outcome === 'stored')
            this.notifyNewOutbound();
        return { queued: outcome === 'stored', envelopeId: envelope.id,
            assetIds: [distill.gene.asset_id, distill.capsule.asset_id, distill.event.asset_id] };
    }
    trackStoredDraft(body, gene, capsule, checks) {
        this.sourceReview?.approveIfAbsent(gene.asset_id, PROXY_ADMISSION, 'admitted by Proxy distillation');
        // A Gene its distiller bound to this project is never published, so it never needs a verification copy.
        if (hubNs.isProjectBoundGene(gene))
            return;
        if (!isCuratableDraft(capsule))
            return;
        const now = new Date(this.now());
        const context = curationContextOf(body, gene, capsule, now, checks);
        if (hasVerificationPlan(context) || !this.verificationContexts?.get(gene.asset_id))
            this.verificationContexts?.put(context);
    }
    async enqueueDraftCandidate(geneAssetId, draftCapsuleAssetId, commit) {
        const [gene, capsule] = await Promise.all([this.assetStore?.get(geneAssetId), this.assetStore?.get(draftCapsuleAssetId)]);
        if (!gene || !capsule)
            return { queued: false, reason: 'candidate_draft_not_stored' };
        const refusal = await this.draftCandidateRefusal({ gene, capsule });
        if (refusal)
            return { queued: false, reason: refusal.error };
        const candidate = hubNs.candidateCapsuleOf({ gene, capsule });
        const envelope = this.createSynchronousAssetSubmitEnvelope([gene, candidate], 'draft_candidate', this.now());
        const outcome = commit(() => this.store.send(envelope).stored);
        if (outcome !== 'stored' && outcome !== 'not_stored')
            return { queued: false, reason: outcome };
        if (outcome === 'stored')
            this.notifyNewOutbound();
        return { queued: outcome === 'stored', ...(outcome === 'not_stored' ? { reason: 'not_stored' } : {}),
            envelopeId: envelope.id, assetIds: [gene.asset_id, candidate.asset_id] };
    }
    /** The control arm of a Hub trial: a turn the Hub's trial Gene was withheld from, settled by its check or a follow-up. */
    async recordTrialControl(body) {
        const input = asRecord(body);
        const assetId = input['asset_id'];
        const withheldId = input['withheld_id'];
        const taskId = input['task_id'];
        const passed = input['passed'];
        const platform = input['platform'];
        if (!isId(assetId) || !isId(withheldId) || !isId(taskId) || (passed !== undefined && typeof passed !== 'boolean') || (platform !== undefined && !isId(platform))) {
            return [400, { recorded: false, error: 'invalid_trial_control' }];
        }
        if (!this.trialControlReporter)
            return [200, { recorded: false, reason: 'trial_control_unavailable' }];
        const report = { assetId, withheldId, taskId, ...(typeof passed === 'boolean' ? { passed } : {}) };
        return [200, await this.relayTrialControl(this.trialControlReporter, report, platform)];
    }
    /** An allocation the Hub took a report for is never named again, so a later turn's report cannot claim it. */
    async relayReuseResult(report, platform) {
        const claim = this.hubTrials?.claim(report, new Date(this.now()));
        const sent = withTrialAllocation(report, claim?.allocation_id, platform);
        const receipt = proxyReuseReceipt(await this.reuseResultReporter.recordReuseResult(sent));
        if (claim)
            this.hubTrials?.settle(claim, receipt, new Date(this.now()));
        return receipt;
    }
    /** A failure to reach the Hub stays retryable. */
    async relayTrialControl(reporter, report, platform) {
        const host = typeof platform === 'string' ? platform : undefined;
        try {
            return { ...await reporter.recordTrialControl({ ...report, ...(host ? { platform: host } : {}), env: runtimeEnvClass(host) }) };
        }
        catch (e) {
            return { recorded: false, reason: safeDaemonErrorMessage(e, MAX_PROXY_TICK_ERROR_LENGTH) };
        }
    }
    enqueueDistillPublication(body, distill, now) {
        const env = this.distillPublicationEnvelope(body, distill, now);
        const register = () => this.registerDistillPublication(env, distill.publish_receipt);
        const atomic = hubNs.isPointVersion(body['ir_version']);
        if (!atomic)
            register();
        const r = atomic ? this.store.sendWithState(env, register) : this.store.send(env);
        if (r.stored)
            this.notifyNewOutbound();
        const status = atomic && !r.stored ? this.atomicDistillReplayStatus(env, distill.publish_receipt) : env.status;
        if (status === undefined)
            return undefined;
        return { id: env.id, message_id: env.id, receiptId: r.receiptId, status, stored: r.stored };
    }
    atomicDistillReplayStatus(env, receipt) {
        const previous = this.store.getById(env.id);
        if (!previous || previous.type !== env.type || previous.runtimeNamespace !== env.runtimeNamespace
            || previous.idempotencyKey !== env.idempotencyKey || wire.canonicalize(previous.payload) !== wire.canonicalize(env.payload)) {
            return undefined;
        }
        this.publishBindingLedger.verify(this.submitEnvelopeAssets(previous), receipt);
        return previous.status;
    }
    registerDistillPublication(envelope, receipt) {
        const bundle = this.submitEnvelopeAssets(envelope);
        this.publishBindingLedger.register(receipt, bundle);
        this.publishBindingLedger.verify(bundle, receipt);
    }
    distillPublicationEnvelope(body, distill, now) {
        const publicationBundle = [distill.gene, distill.capsule, distill.event];
        hubNs.assertEvolutionEventPublishBundle(publicationBundle);
        const composeMeta = recipeComposeMetadataFromBody(asRecord(body));
        const description = nonEmptyTrimmed(composeMeta['description']) ?? nonEmptyTrimmed(body.summary);
        return mailbox.createEnvelope({
            type: 'asset_submit',
            ...(hubNs.isPointVersion(body['ir_version']) ? {
                id: hubNs.publishBindingDigest('atomic-distill-envelope.v1', [this.publishBindingLedger.runtimeDigest, distill.capsule.asset_id]),
            } : {}),
            payload: {
                source: 'conversation_distillation',
                distill_id: distill.distill_id,
                assets: publicationBundle,
                publish_receipt: distill.publish_receipt,
                compose_recipe: body['publish_recipe'] !== false,
                ...composeMeta,
                ...(description ? { description } : {}),
                [OUTBOUND_HUB_MODE_FIELD]: this.currentHubMode(),
            },
            runtimeNamespace: this.deps.runtimeNamespace ?? 'default',
            now,
        });
    }
    async listenIpc(ipc) {
        const requestedPort = this.deps.ipcPort ?? DEFAULT_IPC_PORT;
        if (requestedPort !== 0)
            return ipc.listen(requestedPort);
        for (let attempt = 0; attempt < MAX_EPHEMERAL_IPC_LISTEN_ATTEMPTS; attempt += 1) {
            const assignedPort = await ipc.listen(0);
            if (!util.isFetchForbiddenPort(assignedPort))
                return assignedPort;
            // The outer start() cleanup owns the final listener when retries are exhausted.
            if (attempt === MAX_EPHEMERAL_IPC_LISTEN_ATTEMPTS - 1) {
                throw new Error('proxy_ipc_safe_port_unavailable');
            }
            await ipc.close();
        }
        throw new Error('proxy_ipc_safe_port_unavailable');
    }
    drainTriggerFeedbackRecovery() {
        if (!this.started || this.publishAbortController.signal.aborted || this.feedbackRecovery || !this.deps.triggerFeedback?.recover)
            return;
        const source = this.deps.triggerFeedback;
        const recover = source.recover;
        if (!recover)
            return;
        const signal = this.publishAbortController.signal;
        const attempt = (async () => {
            try {
                const recovery = await recover.call(source, signal);
                if (!this.started || signal.aborted || recovery['deferred'] === true)
                    return;
                const count = (key) => typeof recovery[key] === 'number' && Number.isSafeInteger(recovery[key]) && Number(recovery[key]) >= 0 && Number(recovery[key]) <= 800 ? recovery[key] : undefined;
                const valid = ['scanned', 'localChanged', 'hubConfirmed', 'pending', 'blocked'].every((key) => count(key) !== undefined);
                this.store.setState('trigger_feedback:last_recovery', JSON.stringify({ ok: recovery['ok'] === true && valid, partial: recovery['partial'] === true,
                    scanned: count('scanned'), localChanged: count('localChanged'), hubConfirmed: count('hubConfirmed'), pending: count('pending'), blocked: count('blocked') }));
            }
            catch {
                if (this.started && !signal.aborted)
                    this.recordTickError('core', new Error('trigger_feedback_recovery_unverified'));
            }
        })();
        this.feedbackRecovery = attempt;
        void attempt.finally(() => { if (this.feedbackRecovery === attempt)
            this.feedbackRecovery = undefined; });
    }
    /** 单轮: core pump/TTL/wake + proxy 出站 + hub 入站 + 到点心跳. */
    tick() {
        const run = this.runTick().finally(() => {
            if (this.tickInFlight === run)
                this.tickInFlight = undefined;
        });
        this.tickInFlight = run;
        return run;
    }
    async runTick() {
        const errors = [];
        const finalErrors = [];
        const addFailure = (phase, message, cause) => {
            errors.push({ phase, message });
            finalErrors.push({ message, cause });
        };
        try {
            await this.daemon.tick(); // core + TTL + wake
        }
        catch (err) {
            addFailure('core', this.recordTickError('core', err));
        }
        this.drainTriggerFeedbackRecovery();
        let outbound = emptyOutboundResult();
        let heartbeat;
        try {
            outbound = await this.sync.syncOutbound();
            if (outbound.authFailed && !isSupersededHubAuthFailure(outbound)) {
                // #314: carry the engine's specific auth error (e.g. a2a_auth_required) up here so the operator-visible
                // sync:last_error shows the real code + the correctly-keyed hint, not a generic "auth_failure".
                const detail = outbound.authErrorMessage ?? 'auth_failure';
                const authHint = hubAuthFailureHint(process.env, detail);
                const outboundError = safeDaemonMessage(`outbound_tick: ${detail}${authHint ? `. ${authHint}` : ''}`, MAX_PROXY_TICK_ERROR_LENGTH);
                try {
                    const generation = this.heartbeatGeneration;
                    const reauthed = await this.lifecycle.reauthenticate(outbound);
                    if (reauthed) {
                        heartbeat = { ok: false, reauthed: true };
                        this.recordHeartbeatResult(heartbeat, generation);
                    }
                    else {
                        addFailure('outbound', outboundError, outbound);
                    }
                }
                catch (reauthErr) {
                    addFailure('outbound', outboundError, outbound);
                    addFailure('heartbeat', this.recordTickError('heartbeat', reauthErr));
                }
            }
        }
        catch (err) {
            addFailure('outbound', this.recordTickError('outbound', err));
        }
        let inbound = emptyInboundResult();
        try {
            inbound = await this.sync.syncInbound();
        }
        catch (err) {
            const inboundError = this.recordTickError('inbound', err);
            const authFailure = isAuthLikeError(err);
            if (authFailure && !isSupersededHubAuthFailure(err)) {
                try {
                    const generation = this.heartbeatGeneration;
                    const reauthed = await this.lifecycle.reauthenticate(err);
                    if (reauthed) {
                        heartbeat = { ok: false, reauthed: true };
                        this.recordHeartbeatResult(heartbeat, generation);
                    }
                    else {
                        addFailure('inbound', inboundError, err);
                    }
                }
                catch (reauthErr) {
                    addFailure('inbound', inboundError, err);
                    addFailure('heartbeat', this.recordTickError('heartbeat', reauthErr));
                }
            }
            else if (!authFailure) {
                addFailure('inbound', inboundError);
            }
        }
        if (!heartbeat && this.now() >= this.nextHeartbeatAt) {
            const generation = this.heartbeatGeneration;
            try {
                heartbeat = await this.lifecycle.doHeartbeat();
            }
            catch (err) {
                const message = safeHeartbeatTickErrorMessage(err);
                heartbeat = { ok: false, reauthed: false, error: message };
                this.recordHeartbeatTickException(message);
                addFailure('heartbeat', `heartbeat_tick_exception:${message}`);
            }
            this.recordHeartbeatResult(heartbeat, generation);
        }
        if (finalErrors.length > 0) {
            try {
                this.store.writeStateTransaction(() => {
                    const current = finalErrors.filter(({ cause }) => !isSupersededHubAuthFailure(cause));
                    if (current.length)
                        this.store.setState('sync:last_error', safeDaemonMessage(current.map(({ message }) => message).join('; '), MAX_PROXY_TICK_ERROR_LENGTH));
                    return undefined;
                });
            }
            catch { /* ignore telemetry persistence failures */ }
        }
        const failedPhases = uniqueTickPhases(errors.map((err) => err.phase));
        const fatalCandidate = errors.length > 0 && isFatalTickCandidate(outbound, inbound, failedPhases);
        this.lastTickAt = this.now();
        this.consecutiveTickFailures = fatalCandidate ? this.consecutiveTickFailures + 1 : 0;
        return {
            outbound,
            inbound,
            ...(heartbeat ? { heartbeat } : {}),
            ...(errors.length > 0 ? { errors, failedPhases, fatalCandidate } : { failedPhases: [], fatalCandidate: false }),
        };
    }
    /** 下一轮建议延时: inbound 背压/idle 与 outbound pending cadence 取更快者. */
    nextDelay(last) {
        const inbound = this.sync.nextInboundDelay(last);
        const outbound = this.sync.nextOutboundDelay();
        const hubDirected = last.hasMore || last.nextPollAfterMs !== undefined;
        const syncDelay = outbound !== SYNC_INTERVALS.outboundPending || hubDirected
            ? inbound
            : Math.min(inbound, outbound);
        const heartbeatDelay = Math.max(0, this.nextHeartbeatAt - this.now());
        return Math.min(syncDelay, heartbeatDelay);
    }
    setWakeHandler(wake) {
        this.loopWakeHandler = wake;
    }
    setExpectedNextTick(delayMs) {
        this.nextTickDueAt = delayMs === undefined
            ? undefined
            : this.now() + Math.max(0, delayMs);
    }
    notifyNewOutbound() {
        if (this.loopWakeHandler) {
            this.loopWakeHandler();
            return;
        }
        this.wakeRunner();
    }
    /**
     * Expedite the next heartbeat: clear the failure backoff, mark the heartbeat due now, and wake an
     * in-flight runner sleep() so the next tick runs immediately. Wake-on-event for the pull-based
     * loop — the interruptible sleep() lets this preempt a long backoff wait the way V1's timer-driven
     * loop did (which armed a 0ms timer). The generation bump prevents a tick that was already in
     * flight from overwriting this reschedule. No-op until the daemon is started.
     */
    pokeHeartbeatLoop() {
        if (!this.started || this.lifecycle.isTerminal)
            return;
        this.heartbeatGeneration += 1;
        this.heartbeatFailures = 0;
        this.nextHeartbeatAt = this.now();
        this.wakeRunner();
    }
    /**
     * Interruptible delay for the resident runner loop (bin/evolver-proxy.ts): resolves after `ms`, OR
     * immediately when pokeHeartbeatLoop() fires while sleeping. A poke that lands between ticks (before
     * the next sleep starts) sets wakeRunnerPending so the wake is not lost. The timer is unref'd so it
     * never keeps the process alive on its own.
     */
    async sleep(ms) {
        if (this.wakeRunnerPending) {
            this.wakeRunnerPending = false;
            return;
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.wakeRunnerResolve = undefined;
                resolve();
            }, ms);
            if (typeof timer.unref === 'function')
                timer.unref();
            this.wakeRunnerResolve = () => {
                clearTimeout(timer);
                this.wakeRunnerResolve = undefined;
                resolve();
            };
        });
    }
    wakeRunner() {
        if (this.wakeRunnerResolve)
            this.wakeRunnerResolve();
        else
            this.wakeRunnerPending = true;
    }
    health() {
        return {
            pid: process.pid,
            processStartIdentity: this.runtimeProcessIdentity,
            running: this.started,
            ipcListening: !!this.ipc,
            lifecycleArmed: this.lifecycleArmed,
            ...(this.lifecycle.nodeId ? { nodeId: this.lifecycle.nodeId } : {}),
            lastWriteAt: this.daemon.lastWriteAt(),
            ...(this.lastTickAt !== undefined ? { lastTickAt: this.lastTickAt } : {}),
            ...(this.nextTickDueAt !== undefined ? { nextTickDueAt: this.nextTickDueAt } : {}),
            consecutiveFailures: this.consecutiveTickFailures,
        };
    }
    async stop() {
        this.started = false;
        this.lifecycleArmed = false;
        if (!this.publishAbortController.signal.aborted) {
            this.publishAbortController.abort(new Error('proxy_daemon_stopped'));
        }
        this.nextTickDueAt = undefined;
        if (this.curationTimer) {
            clearInterval(this.curationTimer);
            this.curationTimer = undefined;
        }
        if (this.forceUpdateTimer) {
            clearTimeout(this.forceUpdateTimer);
            this.forceUpdateTimer = undefined;
            this.scheduledForceUpdateKey = undefined;
        }
        // Release a runner blocked on sleep() so shutdown doesn't wait out a long delay.
        this.wakeRunnerPending = false;
        if (this.wakeRunnerResolve)
            this.wakeRunnerResolve();
        try {
            await this.publishRecallVerifier.stop();
        }
        catch { /* best-effort verifier shutdown */ }
        if (this.feedbackRecovery)
            await this.feedbackRecovery;
        await this.drainBackgroundWork();
        let stopError;
        try {
            await this.closeIpc();
        }
        catch (err) {
            stopError = stopError ?? err;
        }
        try {
            await this.daemon.stop();
        }
        catch (err) {
            stopError = stopError ?? err;
        }
        try {
            this.closeStoreOnce();
        }
        catch (err) {
            stopError = stopError ?? err;
        }
        if (stopError)
            throw stopError;
    }
    async drainBackgroundWork() {
        const activeBackground = [];
        if (this.curationInFlight)
            activeBackground.push(this.curationInFlight.catch(() => { }));
        if (this.failedQueueInFlight)
            activeBackground.push(this.failedQueueInFlight.catch(() => { }));
        if (this.tickInFlight)
            activeBackground.push(this.tickInFlight.catch(() => { }));
        if (activeBackground.length === 0)
            return;
        let drainTimer;
        await Promise.race([
            Promise.all(activeBackground),
            new Promise((resolve) => {
                drainTimer = setTimeout(resolve, 2_000);
                drainTimer.unref?.();
            }),
        ]);
        if (drainTimer)
            clearTimeout(drainTimer);
    }
    async closeIpc() {
        const ipc = this.ipc;
        this.ipc = undefined;
        if (!ipc)
            return;
        await ipc.close();
    }
    async closeIpcBestEffort() {
        try {
            await this.closeIpc();
        }
        catch { /* best-effort cleanup */ }
    }
    closeStoreOnce() {
        if (this.storeClosed)
            return;
        this.store.close();
        this.storeClosed = true;
    }
    drainProxyTraceBackfill() {
        const cfg = this.deps.traceBackfill;
        const empty = {
            scanned: 0,
            queued: 0,
            duplicates: 0,
            skipped: 0,
            files: 0,
            reasons: {},
        };
        if (!cfg)
            return empty;
        if (this.traceBackfillDraining)
            return { ...empty, deferred: true };
        this.traceBackfillDraining = true;
        try {
            const stats = backfillProxyTraceUploads({
                dir: cfg.dir,
                store: this.store,
                ...(cfg.env ? { env: cfg.env } : {}),
                now: this.now,
                ...(this.deps.runtimeNamespace ? { runtimeNamespace: this.deps.runtimeNamespace } : {}),
            });
            if (stats.queued > 0)
                this.store.setState('llm_trace_backfill:last_queued', String(stats.queued));
            return stats;
        }
        catch (err) {
            this.store.setState('llm_trace_backfill:last_error', safeDaemonErrorMessage(err, MAX_PROXY_TICK_ERROR_LENGTH));
            return { ...empty, skipped: 1, reasons: { thrown: 1 } };
        }
        finally {
            this.traceBackfillDraining = false;
        }
    }
    recordHeartbeatResult(result, generation) {
        // A poke (pokeHeartbeatLoop) bumps heartbeatGeneration; a tick that began under an older
        // generation has been superseded and must touch neither the failure count nor the schedule.
        if (generation !== this.heartbeatGeneration)
            return;
        // V1 parity (lifecycle/manager.js _consecutiveFailures): every heartbeat failure backs off, not
        // only thrown ones. The adapter maps non-auth 4xx (400/429/...) and unknown_node to a structured
        // { ok:false } result with NO `error` field; the previous `!result.error` predicate left
        // heartbeatFailures at 0 and pinned the cadence at the base interval forever — worst for 429,
        // where the hub is rate-limiting and we kept hammering. A successful reauth (reauthed) is a
        // recovery and resets, matching V1's 'recovered' branch. Hub-unreachable failures are diverted
        // before this point and own their hubUnreachableUntil backoff, which nextHeartbeatDelay()
        // prioritizes, so counting them here is harmless.
        if (result.ok || result.reauthed) {
            this.heartbeatFailures = 0;
        }
        else {
            this.heartbeatFailures += 1;
        }
        this.nextHeartbeatAt = this.now() + this.lifecycle.nextHeartbeatDelay(this.heartbeatFailures);
    }
    recordHeartbeatTickException(message) {
        try {
            this.store.setState('sync:last_error', safeDaemonMessage(`heartbeat_tick_exception:${message}`, MAX_HEARTBEAT_TICK_ERROR_LENGTH));
        }
        catch {
            // The daemon loop must keep running even if telemetry persistence is broken.
        }
    }
    async executeAndReportForceUpdate(directive) {
        if (!this.deps.selfUpdate)
            return { ok: false, reason: 'self_update_not_configured' };
        const currentVersion = this.deps.selfUpdate.currentVersion ?? this.deps.evolverVersion ?? '0.0.0';
        const originalTelemetry = this.deps.selfUpdate.onTelemetry;
        const originalCleanupWarning = this.deps.selfUpdate.onCleanupWarning;
        const selfUpdateDeps = {
            ...this.deps.selfUpdate,
            currentVersion,
            onTelemetry: (result) => {
                reportSelfUpdateLastUpdate(this.store, directive, result, {
                    fromVersion: currentVersion,
                    now: this.now(),
                });
                originalTelemetry?.(result);
            },
            onCleanupWarning: (warning, result) => {
                try {
                    this.store.setState('self_update:last_cleanup_warning', safeDaemonMessage(`self_update_cleanup_warning:${warning}`, MAX_PROXY_TICK_ERROR_LENGTH));
                }
                catch {
                    // The returned result still carries cleanupWarning when operator state is unavailable.
                }
                originalCleanupWarning?.(warning, result);
            },
        };
        return executeForceUpdate(directive, selfUpdateDeps);
    }
    triggerForceUpdateFromHeartbeat(directive, source) {
        if (!this.deps.selfUpdate)
            return;
        const now = this.now();
        const cooldownMs = forceUpdateRetryCooldownMs(process.env);
        const key = forceUpdateDirectiveKey(directive);
        if (this.forceUpdateTriggerInFlight) {
            if (key !== this.forceUpdateLastTriggeredKey)
                this.pendingForceUpdateDirective = { directive, source };
            return;
        }
        if (this.scheduledForceUpdateKey) {
            if (source === 'heartbeat_426') {
                if (this.forceUpdateTimer)
                    clearTimeout(this.forceUpdateTimer);
                this.forceUpdateTimer = undefined;
                this.scheduledForceUpdateKey = undefined;
            }
            else {
                if (key !== this.scheduledForceUpdateKey)
                    this.pendingForceUpdateDirective = { directive, source };
                return;
            }
        }
        if (source !== 'heartbeat_426'
            && this.forceUpdateLastTriggeredAt !== undefined
            && this.forceUpdateLastTriggeredKey === key
            && now - this.forceUpdateLastTriggeredAt < cooldownMs)
            return;
        const delayMs = source === 'heartbeat_200' ? forceUpdateScheduleDelayMs(directive, this.random) : 0;
        if (delayMs > 0) {
            this.forceUpdateLastTriggeredAt = now;
            this.forceUpdateLastTriggeredKey = key;
            this.scheduledForceUpdateKey = key;
            this.reportPendingForceUpdate(directive);
            this.forceUpdateTimer = setTimeout(() => {
                this.forceUpdateTimer = undefined;
                this.scheduledForceUpdateKey = undefined;
                this.startForceUpdateExecution(directive, key);
            }, delayMs);
            return;
        }
        this.startForceUpdateExecution(directive, key);
    }
    startForceUpdateExecution(directive, key) {
        this.forceUpdateTriggerInFlight = true;
        this.forceUpdateLastTriggeredAt = this.now();
        this.forceUpdateLastTriggeredKey = key;
        void this.executeAndReportForceUpdate(directive)
            .catch((err) => {
            this.recordTickError('core', err instanceof Error ? err : new Error(String(err)));
        })
            .finally(() => {
            this.forceUpdateTriggerInFlight = false;
            const pending = this.pendingForceUpdateDirective;
            this.pendingForceUpdateDirective = undefined;
            if (this.started && pending)
                this.triggerForceUpdateFromHeartbeat(pending.directive, pending.source);
        });
    }
    reportPendingForceUpdate(directive) {
        if (!this.deps.selfUpdate)
            return;
        const currentVersion = this.deps.selfUpdate.currentVersion ?? this.deps.evolverVersion ?? '0.0.0';
        reportPendingSelfUpdateLastUpdate(this.store, directive, {
            fromVersion: currentVersion,
            now: this.now(),
        });
    }
    stateNumber(key) {
        const raw = this.store.getState(key);
        if (!raw)
            return null;
        const n = Number(raw);
        return Number.isFinite(n) && n > 0 ? n : null;
    }
    hubAuthFailed() {
        return this.store.getState(HUB_AUTH_STATUS_STATE_KEY) === HUB_AUTH_FAILED;
    }
    markHubAuthFailed(error) {
        const detail = safeDaemonErrorMessage(error, MAX_PROXY_TICK_ERROR_LENGTH);
        const message = safeDaemonMessage(`hub_auth_failed: ${detail}`, MAX_PROXY_TICK_ERROR_LENGTH);
        try {
            recordHubAuthFailure(this.store, error, message);
        }
        catch {
            // A telemetry write failure must not weaken the request-level fail-closed response.
        }
    }
    hubAuthFailureBody(extra = {}) {
        return {
            error: 'hub_credential_revoked_or_invalid',
            auth_status: HUB_AUTH_FAILED,
            local_fallback: false,
            retryable: false,
            operator_action: 'reauthenticate_hub',
            ...extra,
        };
    }
    async localSearchAssets(query) {
        const limit = Math.max(1, Math.min(Number(query.limit ?? 5), 25));
        const local = this.assetStore ? await this.assetStore.search(query) : [];
        return local.filter((asset) => asset.type !== 'AntiGene').slice(0, limit);
    }
    qualifyAssets(assets, limit = assets.length, rawAssets, recall) {
        if (!this.benchmark)
            return { assets: assets.slice(0, limit) };
        // 放在缓存、远端await之后；普通审批或cache TTL不能覆盖刚撤销的来源资格。
        const snapshot = recall?.review.unavailable ? undefined : this.sourceProvenance?.snapshot();
        const reviewed = recall ? recall.review.snapshot : this.sourceReview?.snapshot();
        const sourceQualifications = assets.map((asset) => {
            const raw = rawAssets?.get(asset) ?? asset;
            const decision = assetstore.assessSourceEligibility(raw, snapshot?.get(raw.asset_id), this.benchmark);
            const withheld = recall?.review.unavailable ? 'review_unavailable'
                : benchmarkReviewWithholding(raw, reviewed, snapshot?.get(raw.asset_id), decision.allowed, recall?.withheld.has(asset));
            return { ...decision, ...(withheld ? { allowed: false, reason: withheld } : {}),
                assetId: asset.asset_id, benchmarkId: this.benchmark.benchmarkId };
        });
        return { assets: assets.filter((_asset, index) => sourceQualifications[index].allowed).slice(0, limit), sourceQualifications };
    }
    respondAssetSearch(ctx, query, assets, limit, extra = {}) {
        const qualified = this.qualifyAssets(assets, limit);
        ctx.json(200, { results: qualified.assets, ...qualified, query, ...extra, ...(this.benchmark ? { benchmarkId: this.benchmark.benchmarkId } : {}) });
    }
    recordBountyMiss(sessionId, lookup, nodeId) {
        if (!this.hub.bounties || this.shadowMode || nodeId !== this.feedbackNodeId())
            return undefined;
        const hasText = !!lookup.text?.trim();
        const hasSignals = !!lookup.signalsAny?.some((item) => item.trim());
        if (hasText === hasSignals)
            return undefined;
        const scope = hubNs.sanitizeBountyLookupScope(lookup, this.deps.publishSanitizeEnv ?? process.env);
        return scope ? this.bountyConsent.recordMiss(sessionId, scope, this.now(), nodeId) : undefined;
    }
    qualifyFetch(ids, assets, missing, admission, rawAssets, verification) {
        const status = admission.review.unavailable ? REVIEW_UNAVAILABLE_FETCH : {};
        const qualified = this.qualifyAssets(assets, assets.length, rawAssets, admission);
        const missingIds = this.benchmark ? ids.filter((id) => !qualified.assets.some((asset) => assetMatchesId(asset, id))) : [...missing];
        const matches = verification && !admission.review.unavailable && qualified.assets.filter((asset) => {
            const raw = rawAssets?.get(asset);
            return raw?.type === 'Gene' && raw.asset_id === verification.gene_asset_id
                && asRecord(asset['recall'])['trial'] !== true && !admission.withheld.has(asset);
        });
        const raw = matches && matches.length === 1 ? rawAssets?.get(matches[0]) : undefined;
        const verified = raw && wire.verifyAssetId(raw);
        return { ...qualified, missing: missingIds, ...status, ...(verified ? { decision_verification: verification } : {}) };
    }
    /** A Hub trial needs this Proxy to relay the turn's control report and to name the injection in its reuse report. */
    runsHubTrials() {
        return !this.benchmark && this.trialControlReporter !== undefined && this.hubTrials !== undefined;
    }
    async recallAssets(query, options) {
        const hub = this.deps.hub;
        try {
            return hub.fetchPage ? await hub.fetchPage(query, options) : { assets: await hub.fetch(query, options), confirmRequired: false };
        }
        catch (error) {
            const blocked = hubAntiAbuseFailure(error);
            if (blocked)
                return { blocked };
            if (!isAuthLikeError(error))
                throw error;
            this.markHubAuthFailed(error);
            return null;
        }
    }
    retryLocalRecallCleanup() {
        for (const reservation of this.localRecallCleanup) {
            void reservation.failure.retryCleanup().then(() => {
                if (reservation.failure.cleanupComplete && this.localRecallCleanup.delete(reservation))
                    reservation.release();
            }, () => { });
        }
    }
    async localRecall(text, projectDir, { limit, beforeFinish = Promise.resolve() }) {
        const store = this.assetStore, provenance = this.sourceProvenance, review = this.sourceReview;
        if (!store)
            return undefined;
        // One mutable ledger pair cannot authorize Union sources or a read-only foreign pool.
        if (store instanceof assetstore.UnionReadStore || store instanceof assetstore.ForeignJsonlSource
            || !provenance || !review) {
            return { assets: [], diagnostics: { considered: 0, injected: 0, error: 'local_recall_qualification_unavailable' } };
        }
        this.retryLocalRecallCleanup();
        // A store read cannot be cancelled once started; after a timeout it may still be running, and a second one on
        // top would only pile up.
        const startedAt = this.now();
        const recentlyStarted = this.localRecallStartedAt !== undefined && startedAt - this.localRecallStartedAt < LOCAL_RECALL_STALE_MS;
        if (recentlyStarted || this.localReadsOutstanding >= MAX_OUTSTANDING_LOCAL_READS) {
            return { assets: [], diagnostics: { considered: 0, injected: 0, error: 'local_recall_busy' } };
        }
        this.localRecallStartedAt = startedAt;
        this.localReadsOutstanding += 1;
        const preparationStarted = performance.now();
        const controller = new AbortController();
        let timer;
        const timedOut = new Promise((_resolve, reject) => {
            controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
        });
        const expire = () => controller.abort(new Error('local_recall_timeout'));
        timer = setTimeout(expire, this.localRecallTimeoutMs);
        const recall = (async () => {
            const read = await recallFromLocalStore(store, text, projectDir);
            clearTimeout(timer);
            const remaining = this.localRecallTimeoutMs - (performance.now() - preparationStarted);
            controller.signal.throwIfAborted();
            if (remaining <= 0)
                throw new Error('local_recall_timeout');
            // Hub owns its own wait; resume only the unused local-work budget after its page settles.
            await beforeFinish;
            controller.signal.throwIfAborted();
            const deadline = performance.now() + remaining;
            timer = setTimeout(expire, remaining);
            const reuse = await this.localReuseTallies({ signal: controller.signal, deadlineAt: Date.now() + remaining });
            controller.signal.throwIfAborted();
            if (performance.now() >= deadline)
                throw new Error('local_recall_timeout');
            // Take fresh approval only after asynchronous history work, with no await before ranking.
            const outcome = read.finish({ provenance: provenance.snapshotNow(), review: review.snapshotNow(),
                referenceScope: store.referenceScope, ...(this.benchmark ? { benchmark: this.benchmark } : {}) }, reuse, limit);
            if (performance.now() >= deadline)
                throw new Error('local_recall_timeout');
            return outcome;
        })();
        // Timeout can return Hub while a read or its cleanup is still owned by this reservation.
        void Promise.allSettled([recall, beforeFinish]).then(([result]) => {
            const release = () => {
                this.localReadsOutstanding -= 1;
                if (this.localRecallStartedAt === startedAt)
                    this.localRecallStartedAt = undefined;
            };
            if (result.status === 'rejected' && result.reason instanceof events.AuditCleanupError && !result.reason.cleanupComplete) {
                this.localRecallCleanup.add({ failure: result.reason, release });
                this.retryLocalRecallCleanup();
            }
            else
                release();
        });
        try {
            return await Promise.race([recall, timedOut]);
        }
        catch (error) {
            // A cooperative deadline can reject before the timer gets its event-loop turn.
            if (error instanceof Error && error.message === 'local_recall_timeout')
                controller.abort(error);
            // Local recall only adds candidates: a store it cannot read must not cost the Hub's recall.
            return { assets: [], diagnostics: { considered: 0, injected: 0, error: safeDaemonErrorMessage(error, 200) } };
        }
        finally {
            clearTimeout(timer);
        }
    }
    async localFetchAssets(ids) {
        const hits = [];
        for (const id of ids) {
            const local = this.assetStore ? await this.assetStore.get(id) : null;
            hits.push(assetMatchesId(local, id) ? hubNs.enrichCapsuleForStepRecall(local) : null);
        }
        const admission = this.recallAdmission();
        const assets = [];
        const missing = [];
        ids.forEach((id, index) => {
            const asset = hits[index];
            if (asset && admission.retain(asset, 'local'))
                assets.push(asset);
            else
                missing.push(id);
        });
        return this.qualifyFetch(ids, assets, missing, admission);
    }
    recallAdmission() {
        const review = this.readRecallReview();
        const deferred = new Set([...this.deferredReuseEvidence.values(), ...this.bufferedReuseEvidence.values()]
            .filter((event) => event.outcome !== 'success').map((event) => event.assetId));
        const withheld = new Set();
        return {
            review, withheld,
            retain: (asset) => {
                if (!review.unavailable && !deferred.has(asset.asset_id) && !this.hasAuditObservationHold(asset.asset_id)
                    && !isAssetReuseQuarantined(asset.asset_id, review.snapshot, this.pendingRealtimeQuarantines, this.pendingAuditQuarantines))
                    return true;
                if (!this.benchmark)
                    return false;
                // Benchmark recall reports why a candidate was withheld.
                withheld.add(asset);
                return true;
            },
        };
    }
    readRecallReview() {
        if (!this.reuseRetryCheckpointReadable())
            return { snapshot: undefined, unavailable: true };
        try {
            return { snapshot: this.sourceReview?.snapshotNow(), unavailable: false };
        }
        catch {
            // #1670: a Hub delivery carries no independent evidence of the current local review decision.
            return { snapshot: undefined, unavailable: true };
        }
    }
    reviewFetchPreflightError() {
        if (!this.reuseRetryCheckpointReadable())
            return 'reuse_quarantine_retry_checkpoint_read_failed';
        try {
            this.sourceReview?.assertReadableNow();
            return undefined;
        }
        catch (error) {
            return safeDaemonErrorMessage(error, 200);
        }
    }
    rememberDeliveredReviewAsset(assetId, sender) {
        if (!this.reviewSubmitter || !sender)
            return;
        this.deliveredReviewAssets.delete(assetId);
        this.deliveredReviewAssets.set(assetId, sender);
        if (this.deliveredReviewAssets.size > MAX_REVIEW_DELIVERY_IDENTITIES) {
            this.deliveredReviewAssets.delete(this.deliveredReviewAssets.keys().next().value);
        }
    }
    afterReuseResultRecorded(report, receipt, expectedDestination) {
        if (!receipt.recorded || receipt.eligible === false)
            return;
        const event = receipt.counted !== false ? reuseQuarantineEvidence(report) : undefined;
        if (event && (event.outcome === 'success' || this.sourceReview)) {
            this.rememberAcceptedReuseEvidence(event);
        }
        if (expectedDestination !== undefined)
            return;
        void this.forwardReuseResultReview(report).catch(() => { });
    }
    rememberAcceptedReuseEvidence(event) {
        const receivedAt = Date.now();
        const readable = this.reuseRetryCheckpointReadable();
        if (event.outcome === 'success' && readable && this.persistReuseSuccess(event.assetId)) {
            this.updateReuseRetryCheckpoint(() => { });
            return;
        }
        const review = event.outcome !== 'success' && readable && this.sourceReview
            ? readExistingRecordSafe(this.sourceReview, event.assetId) : undefined;
        const sameTimeApproval = review?.state === 'approved' && Date.parse(review.at) === receivedAt ? review : undefined;
        bufferDeferredReuse(this.bufferedReuseEvidence, {
            ...event, deferredAt: receivedAt, ...(sameTimeApproval ? { receiptApproval: sameTimeApproval } : {}),
        });
        if (readable && this.updateReuseRetryCheckpoint(() => { }) && review !== undefined)
            this.retryDeferredReuseEvidence(event.assetId);
    }
    persistReuseSuccess(assetId) {
        try {
            // Keep the accepted success durable if checkpoint cleanup subsequently fails.
            this.store.setState(reuseSuccessStateKey(assetId), '1');
            return true;
        }
        catch {
            return false;
        }
    }
    applyAcceptedNegativeEvidence(event) {
        if (!this.reuseRetryCheckpointReadable())
            return;
        try {
            if (this.reuseQuarantineBlocked(event.assetId))
                return;
        }
        catch (error) {
            this.recordTickError('core', new Error('reuse_quarantine_success_read_failed', { cause: error }));
            return;
        }
        if (!isDeepStrictEqual(this.deferredReuseEvidence.get(event.key), event))
            return;
        const expectedAttempt = this.pendingRealtimeQuarantines.get(event.assetId);
        const previousCount = this.reuseNegativeStreaks.get(event.assetId);
        const wasSeen = this.reuseAutoQuarantineSeenTasks.has(event.key);
        const attempt = this.sourceReview && planRealtimeQuarantine(event, this.sourceReview, this.reuseNegativeStreaks, this.reuseAutoQuarantineSeenTasks);
        if (attempt === 'deferred')
            return;
        let consumed = false;
        const stored = this.updateReuseRetryCheckpoint(() => {
            if (this.reuseQuarantineBlocked(event.assetId) || !isDeepStrictEqual(this.deferredReuseEvidence.get(event.key), event)
                || !isDeepStrictEqual(this.pendingRealtimeQuarantines.get(event.assetId), expectedAttempt))
                return;
            if (attempt)
                this.pendingRealtimeQuarantines.set(event.assetId, attempt);
            this.deferredReuseEvidence.delete(event.key);
            consumed = true;
        });
        if (!stored || !consumed) {
            if (!wasSeen)
                this.reuseAutoQuarantineSeenTasks.delete(event.key);
            if (previousCount === undefined)
                this.reuseNegativeStreaks.delete(event.assetId);
            else
                this.reuseNegativeStreaks.set(event.assetId, previousCount);
        }
        else if (attempt && this.sourceReview) {
            this.retryRealtimeQuarantine(this.sourceReview, event.assetId, attempt);
        }
    }
    retryDeferredReuseEvidence(assetId) {
        const deferred = [...this.deferredReuseEvidence.values()].filter((event) => assetId === undefined || assetId === event.assetId);
        const pendingSuccess = new Set();
        for (const event of deferred) {
            if (event.outcome !== 'success')
                continue;
            if (this.persistReuseSuccess(event.assetId))
                this.updateReuseRetryCheckpoint(() => { });
            else
                pendingSuccess.add(event.assetId);
        }
        for (const event of deferred) {
            if (event.outcome !== 'success' && !pendingSuccess.has(event.assetId))
                this.applyAcceptedNegativeEvidence(event);
        }
        return pendingSuccess;
    }
    retryPendingReuseQuarantines(review, pendingSuccess) {
        const superseded = new Map();
        this.reconcileCommittedAuditQuarantines(review);
        for (const [assetId, pending] of [...this.pendingRealtimeQuarantines]) {
            if (!pendingSuccess.has(assetId))
                this.retryRealtimeQuarantine(review, assetId, pending);
        }
        for (const [assetId, pending] of this.pendingAuditQuarantines) {
            if (pendingSuccess.has(assetId))
                continue;
            // A realtime write can produce the same reason without settling the audit attempt.
            if (reuseAttemptSuperseded(pending, readExistingRecordSafe(review, assetId))) {
                superseded.set(assetId, pending);
            }
        }
        return superseded;
    }
    reconcileCommittedAuditQuarantines(review) {
        if (![...this.pendingAuditQuarantines.values()].some(attempt => attempt.revision !== undefined))
            return;
        // The append can survive a failed SQLite COMMIT and a later operator decision.
        // Read history before acquiring the mailbox write lock, then recheck ownership inside it.
        const matches = (record) => {
            const pending = this.pendingAuditQuarantines.get(record.assetId);
            return pending?.revision !== undefined && pending.revision === record.reuseAuditRevision && pending.reason === record.reason;
        };
        let committed;
        try {
            committed = review.history().filter(matches);
        }
        catch (error) {
            this.recordTickError('core', new Error('reuse_quarantine_history_read_failed', { cause: error }));
            return;
        }
        if (committed.length)
            this.updateReuseRetryCheckpoint(() => {
                for (const record of committed) {
                    if (matches(record))
                        this.pendingAuditQuarantines.delete(record.assetId);
                }
            });
    }
    retryRealtimeQuarantine(review, assetId, pending) {
        const matches = () => isDeepStrictEqual(this.pendingRealtimeQuarantines.get(assetId), pending);
        const result = tryQuarantineInLedger(review, assetId, pending, (_id, _previous, _reason, append) => this.appendAuthorizedReuseQuarantine(assetId, matches, append));
        if (result !== undefined)
            this.updateReuseRetryCheckpoint(() => {
                if (matches())
                    this.pendingRealtimeQuarantines.delete(assetId);
            });
    }
    hasDeferredReuse(assetId, outcome) {
        return [...this.deferredReuseEvidence.values(), ...this.bufferedReuseEvidence.values()]
            .some((event) => event.assetId === assetId && (outcome === undefined || event.outcome === outcome));
    }
    reuseQuarantineBlocked(assetId) {
        return this.hasDeferredReuse(assetId, 'success') || this.store.getState(reuseSuccessStateKey(assetId)) === '1';
    }
    appendAuthorizedReuseQuarantine(assetId, observed, append) {
        // The ledger already holds its lock. SQLite guards just the final append against peer mutations.
        let record = null;
        const written = this.store.writeStateTransaction(() => {
            if (!this.restoreReuseRetries() || !observed() || this.reuseQuarantineBlocked(assetId))
                return false;
            record = append();
            return true;
        });
        if (!written)
            throw new Error('reuse_quarantine_authority_changed');
        return record;
    }
    supersededAuditReason(assetId, observation) {
        const pending = this.pendingAuditQuarantines.get(assetId);
        if (pending && reuseAttemptSuperseded(pending, observation))
            return pending.reason;
        return undefined;
    }
    clearPendingAuditQuarantine(assetId, expected, overlay) {
        if (expected === undefined && overlay === undefined)
            return;
        this.recordAuditCheckpointChange(assetId, false, () => {
            if (expected !== undefined && isDeepStrictEqual(this.pendingAuditQuarantines.get(assetId), expected)) {
                this.pendingAuditQuarantines.delete(assetId);
            }
            if (overlay !== undefined && this.auditUnobserved.get(assetId) === overlay)
                this.auditUnobserved.delete(assetId);
        });
    }
    clearAuditObservationHold(assetId, expected) {
        if (expected === undefined)
            return;
        this.recordAuditCheckpointChange(assetId, false, () => {
            if (this.auditUnobserved.get(assetId) === expected)
                this.auditUnobserved.delete(assetId);
        });
    }
    hasAuditObservationHold(assetId) {
        return this.auditUnobserved.has(assetId)
            || this.bufferedAuditChanges.some((change) => change.hold && change.assetId === assetId);
    }
    rememberAuditQuarantine(assetId, attempt, observed) {
        const revision = randomUUID();
        this.recordAuditCheckpointChange(assetId, true, () => {
            if (!observed() || this.reuseQuarantineBlocked(assetId))
                return;
            this.pendingAuditQuarantines.set(assetId, { ...attempt, source: 'audit', revision });
            this.auditUnobserved.delete(assetId);
        });
    }
    recordAuditCheckpointChange(assetId, hold, apply) {
        this.bufferedAuditChanges.push({ assetId, hold, apply });
        this.updateReuseRetryCheckpoint(() => { });
    }
    reuseRetryCheckpointReadable() {
        return this.restoreReuseRetries();
    }
    readReuseRetryCheckpoint() {
        const saved = this.store.getState(REUSE_RETRY_CHECKPOINT);
        if (saved !== undefined)
            this.reuseRetryCheckpointObserved = true;
        return saved;
    }
    restoreReuseRetries() {
        try {
            const saved = this.readReuseRetryCheckpoint();
            if (saved === undefined && this.reuseRetryCheckpointObserved) {
                this.reuseRetryCheckpointUnavailable = true;
                return false;
            }
            const checkpoint = saved === undefined ? { deferred: [], pending: [] } : parseReuseRetryCheckpoint(saved);
            const { deferred, pending, auditUnobserved = [], auditRevisions = [] } = checkpoint;
            const stillHeld = (assetId) => this.store.getState(reuseSuccessStateKey(assetId)) !== '1';
            const observedHolds = pending.filter(([assetId]) => stillHeld(assetId));
            const unobservedHolds = auditUnobserved.filter(stillHeld);
            const remainingEvidence = deferred.filter((event) => stillHeld(event.assetId));
            const bufferedResolvedKeys = [...this.bufferedReuseEvidence.values()].filter((event) => !stillHeld(event.assetId)).map((event) => event.key);
            const bufferedResolvedChanges = this.bufferedAuditChanges.filter((change) => !stillHeld(change.assetId));
            const revisions = new Map(auditRevisions);
            this.deferredReuseEvidence.clear();
            for (const event of remainingEvidence)
                bufferDeferredReuse(this.deferredReuseEvidence, event);
            for (const key of bufferedResolvedKeys)
                this.bufferedReuseEvidence.delete(key);
            for (const change of bufferedResolvedChanges)
                this.bufferedAuditChanges.splice(this.bufferedAuditChanges.indexOf(change), 1);
            this.pendingRealtimeQuarantines.clear();
            this.pendingAuditQuarantines.clear();
            for (const [assetId, attempt] of observedHolds) {
                const target = attempt.source === 'audit' ? this.pendingAuditQuarantines : this.pendingRealtimeQuarantines;
                target.set(assetId, attempt);
            }
            this.auditUnobserved.clear();
            for (const assetId of unobservedHolds)
                this.auditUnobserved.set(assetId, revisions.get(assetId) ?? '');
            this.reuseRetryCheckpoint = saved;
            this.reuseRetryCheckpointUnavailable = false;
            return true;
        }
        catch (error) {
            if (!this.reuseRetryCheckpointUnavailable) {
                this.recordTickError('core', new Error('reuse_quarantine_retry_checkpoint_read_failed', { cause: error }));
            }
            this.reuseRetryCheckpointUnavailable = true;
            return false;
        }
    }
    updateReuseRetryCheckpoint(apply) {
        let saved;
        try {
            // Refresh under the SQLite write transaction so no peer can modify the checkpoint
            // between observing it and applying these local operations.
            const written = this.store.writeStateTransaction(() => {
                if (!this.restoreReuseRetries())
                    return false;
                for (const event of this.bufferedReuseEvidence.values())
                    bufferDeferredReuse(this.deferredReuseEvidence, event);
                for (const change of this.bufferedAuditChanges) {
                    if (!change.hold || this.store.getState(reuseSuccessStateKey(change.assetId)) !== '1')
                        change.apply();
                }
                apply();
                const auditRevisions = [...this.auditUnobserved].filter(([, revision]) => revision !== '');
                const current = {
                    deferred: [...this.deferredReuseEvidence.values()],
                    pending: [...this.pendingRealtimeQuarantines, ...this.pendingAuditQuarantines],
                    ...(this.auditUnobserved.size > 0 ? {
                        auditUnobserved: [...this.auditUnobserved.keys()],
                    } : {}),
                    ...(auditRevisions.length > 0 ? { auditRevisions } : {}),
                };
                if (this.reuseRetryCheckpoint === undefined && current.deferred.length === 0 && current.pending.length === 0
                    && current.auditUnobserved === undefined)
                    return true;
                saved = JSON.stringify(current);
                if (saved !== this.reuseRetryCheckpoint)
                    this.store.setState(REUSE_RETRY_CHECKPOINT, saved);
                return true;
            });
            if (!written)
                return false;
            if (saved !== undefined) {
                this.reuseRetryCheckpoint = saved;
                this.reuseRetryCheckpointObserved = true;
            }
            this.bufferedReuseEvidence.clear();
            this.bufferedAuditChanges.length = 0;
            return true;
        }
        catch (error) {
            // Recall refreshes from SQLite; only uncommitted input remains buffered after a failure.
            this.reuseRetryCheckpointUnavailable = true;
            this.recordTickError('core', new Error('reuse_quarantine_retry_checkpoint_write_failed', { cause: error }));
            return false;
        }
    }
    async forwardReuseResultReview(report) {
        const senderId = this.feedbackNodeId();
        if (!this.reviewSubmitter || this.shadowMode || !senderId
            || !(await isReviewableReuseReport(report, this.sourceProvenance, this.assetStore, this.deliveredReviewAssets.get(report.assetId) === senderId)))
            return;
        const result = await hubNs.submitHubReview({
            submit: (assetId, review) => this.reviewSubmitter.submitAssetReview(assetId, review),
            ...(this.reviewHistory ? { history: this.reviewHistory } : {}),
            senderId,
            now: this.now,
        }, buildReuseReviewParams(report));
        const reason = result.cooldown === 'pending' ? 'review_reconciliation_pending' : result.reason;
        if (reason === 'review_reconciliation_pending' || reason === 'review_history_unavailable' || reason === 'review_history_capacity') {
            this.recordTickError('core', new Error(reason));
        }
    }
    feedbackNodeId() {
        try {
            // A configured runtime identity is authoritative, even when unavailable.
            // Only direct callers without that provider may use the stored hello identity.
            const node = this.deps.currentNodeId ? this.deps.currentNodeId() : this.lifecycle.nodeId;
            return typeof node === 'string' && node.trim() ? node : undefined;
        }
        catch {
            return undefined;
        }
    }
    asRequestClient(ctx, fn) {
        const client = hubNs.clientIdentityFromHeaders(ctx.req.headers);
        this.deps.recentClients?.record(client);
        return hubNs.withRequestClient(client, fn);
    }
    async handleProxyRoute(ctx) {
        this.lastRouteAt = this.now();
        const expectedHeader = singleHeader(ctx.req.headers['x-evomap-expected-hub-mode']);
        if (hubModeMismatch(expectedHeader, this.deps.hubMode)) {
            ctx.json(409, { error: 'proxy_hub_mode_mismatch' });
            return true;
        }
        const handledAtp = await this.handleAtpRoute(ctx);
        if (handledAtp)
            return true;
        const handledBounty = await handleBountyRoute(ctx, {
            hub: this.hub,
            hubMode: this.deps.hubMode,
            shadowMode: this.shadowMode,
            referenceScope: this.referenceStore?.scope,
            budget: this.bountyBudget,
            consent: this.bountyConsent,
            ipcToken: this.deps.ipcToken,
            nodeId: () => this.feedbackNodeId(),
            sanitizeEnv: this.deps.publishSanitizeEnv ?? process.env,
            now: this.now,
            hubAuthFailed: () => this.hubAuthFailed(),
            markHubAuthFailed: (error) => this.markHubAuthFailed(error),
            hubAuthFailureBody: (extra) => this.hubAuthFailureBody(extra),
            isAuthError: isAuthLikeError,
            formatError: (error) => safeDaemonErrorMessage(error, MAX_PROXY_TICK_ERROR_LENGTH),
            reviewUnavailable: () => this.reviewFetchPreflightError() !== undefined,
            admitAsset: (asset) => {
                const admission = this.recallAdmission();
                if (!admission.retain(asset, 'hub') || admission.withheld.has(asset))
                    return false;
                this.rememberDeliveredReviewAsset(asset.asset_id, this.feedbackNodeId());
                return true;
            },
        });
        if (handledBounty)
            return true;
        if (ctx.route === 'POST /trigger-feedback/sync' || ctx.route === 'POST /trigger-feedback/get') {
            const action = ctx.route.endsWith('/sync') ? 'sync' : 'get';
            const body = asRecord(await ctx.readJson());
            const runId = body['run_id'];
            const remote = body['remote'] ?? false;
            if (typeof runId !== 'string' || !runId.trim() || Buffer.byteLength(runId) > 256 || typeof remote !== 'boolean'
                || Object.keys(body).some((key) => key !== 'run_id' && key !== 'remote') || (action === 'get' && remote)) {
                ctx.json(400, { ok: false, reason: 'trigger_feedback_invalid_input' });
                return true;
            }
            if (action === 'sync' && this.shadowMode) {
                ctx.json(403, { ok: false, reason: 'shadow_mode' });
                return true;
            }
            if (!this.deps.triggerFeedback) {
                ctx.json(501, { ok: false, reason: 'trigger_feedback_source_unbound' });
                return true;
            }
            ctx.json(200, await this.deps.triggerFeedback.invoke(action, runId, remote));
            return true;
        }
        if (ctx.route === 'GET /proxy/status') {
            const publishReceiptDiagnostics = safePublishReceiptDiagnostics(this.hub);
            const nodeId = this.deps.hubMode === 'private' ? this.feedbackNodeId() : this.lifecycle.nodeId;
            let feedbackDestinationId;
            try {
                const boundFeedback = isPrivateBoundReuseFeedback(this.deps.boundReuseFeedback)
                    ? this.deps.boundReuseFeedback : undefined;
                const candidate = this.deps.hubMode === 'private' && !this.shadowMode
                    ? boundFeedback?.feedbackDestinationId() : undefined;
                feedbackDestinationId = privateFeedbackDestinationId(candidate, nodeId, this.deps.runtimeNamespace ?? 'default');
            }
            catch { /* A missing adapter identity disables bound feedback without breaking health checks. */ }
            ctx.json(200, {
                running: true,
                status: 'running',
                health: this.health(),
                proxy_protocol_version: PROXY_PROTOCOL_VERSION,
                ...(this.benchmark ? { benchmark_id: this.benchmark.benchmarkId, source_qualification_mode: 'enforce' } : {}),
                schema_version: PROXY_STATUS_SCHEMA_VERSION,
                hub_mode: this.deps.hubMode ?? 'public',
                ...(this.deps.hubUrl ? { hub_url: this.deps.hubUrl } : {}),
                ...(this.deps.hubSource ? { hub_source: this.deps.hubSource } : {}),
                runtime_namespace: this.deps.runtimeNamespace ?? 'default',
                node_id: nodeId ?? null,
                ...(feedbackDestinationId ? {
                    feedback_destination_id: feedbackDestinationId,
                    feedback_destination_id_format: 'proxy-bound.v1',
                } : {}),
                recipe_execution_scope: recipeIpcScope(this.hub.recipes?.execution),
                ...(this.verificationContexts && this.sourceReview ? {
                    background_curation: curationStatus(this.verificationContexts, this.sourceReview, this.deps.publishVerifierForRoot !== undefined, this.publishMode(), this.deps.requirePublishPolicy, this.curationPassErrors),
                } : {}),
                ...(this.distillOutcomes ? { distillation: this.distillOutcomes.summary(new Date(this.now())) } : {}),
                outbound_pending: this.store.countPending('proxy', this.deps.runtimeNamespace),
                inbound_pending: this.store.countPending('agent', this.deps.runtimeNamespace) + this.store.countPending('core', this.deps.runtimeNamespace),
                last_sync_at: this.store.getState('sync:last_sync_at') ?? null,
                last_sync_error: this.store.getState('sync:last_error') || null,
                hub_trial_error: this.hubTrials?.diagnostic,
                hub_auth_status: this.store.getState('hub:auth_status') || null,
                hub_auth_failure_policy: this.hubAuthFailurePolicy,
                reauth_backoff_until: this.stateNumber('lifecycle:reauth_until'),
                hello_rate_limit_until: this.stateNumber('lifecycle:hello_rl_until'),
                publish_recall_verify: this.publishRecallVerifier.status(),
                ...(publishReceiptDiagnostics ? { publish_receipt_diagnostics: publishReceiptDiagnostics } : {}),
            });
            return true;
        }
        if (ctx.route === 'POST /proxy/restart') {
            if (!this.deps.onRestartRequested) {
                ctx.json(501, { ok: false, error: 'restart_unsupported' });
                return true;
            }
            ctx.json(202, { ok: true, restarting: true, pid: process.pid });
            setImmediate(() => this.deps.onRestartRequested?.());
            return true;
        }
        if (ctx.route === 'POST /mailbox/poll') {
            const body = asRecord(await ctx.readJson());
            const limit = boundedRequestLimit(body['limit'], 10, 50);
            if (limit === undefined) {
                ctx.json(400, { error: 'invalid_limit' });
                return true;
            }
            const channel = typeof body['channel'] === 'string' ? body['channel'] : undefined;
            const type = typeof body['type'] === 'string' && body['type'] ? body['type'] : undefined;
            const runtimeNamespace = legacyMailboxRuntimeNamespace(channel, this.deps.runtimeNamespace ?? 'default');
            const messages = runtimeNamespace === undefined
                ? []
                : this.store.list({
                    status: 'pending',
                    direction: mailboxDirection(body['direction']) ?? 'inbound',
                    runtimeNamespace,
                    ...(type ? { type } : {}),
                    limit,
                }).map(mailbox.legacyMailboxMessage);
            ctx.json(200, { messages, count: messages.length });
            return true;
        }
        if (await this.collaborationFacade.handle(ctx))
            return true;
        if (['POST /reference/import', 'POST /reference/search', 'POST /reference/fetch', 'POST /reference/context'].includes(ctx.route)) {
            const body = asRecord(await ctx.readJson());
            if (hubModeMismatch(body['expected_hub_mode'], this.deps.hubMode)) {
                ctx.json(409, { error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            if (!this.referenceStore) {
                ctx.json(503, { error: 'reference_store_not_configured' });
                return true;
            }
            try {
                if (ctx.route === 'POST /reference/import')
                    ctx.json(200, this.referenceStore.import(body['batch']));
                else {
                    const query = reference.normalizeReferenceQuery(asRecord(body['query']));
                    if (ctx.route === 'POST /reference/search')
                        ctx.json(200, this.referenceStore.search(query));
                    else if (ctx.route === 'POST /reference/context')
                        ctx.json(200, this.referenceStore.context(query, body['max_chars'] === undefined ? undefined : Number(body['max_chars'])));
                    else {
                        if (this.hubAuthFailed()) {
                            ctx.json(401, this.hubAuthFailureBody());
                            return true;
                        }
                        if (!this.hub.references) {
                            ctx.json(501, { error: 'reference_hub_unsupported' });
                            return true;
                        }
                        const page = reference.decodeReferencePage(await this.hub.references.fetch(query), true);
                        const receipt = page.results.length ? this.referenceStore.import(page.results, 'hub') : { status: 'stored_reference', stored: 0, duplicates: 0, asset_ids: [], executable: false };
                        ctx.json(200, { ...receipt, ...page });
                    }
                }
            }
            catch (error) {
                const blocked = hubAntiAbuseFailure(error);
                if (blocked)
                    ctx.json(blocked.status, blocked.body);
                else if (isAuthLikeError(error)) {
                    this.markHubAuthFailed(error);
                    ctx.json(401, this.hubAuthFailureBody());
                }
                else
                    ctx.json(400, { error: safeDaemonErrorMessage(error, MAX_PROXY_TICK_ERROR_LENGTH) });
            }
            return true;
        }
        if (ctx.route === 'POST /asset/search') {
            const body = (await ctx.readJson());
            if (reference.hasEvidenceMode(body)) {
                ctx.json(400, { error: 'use_reference_endpoint' });
                return true;
            }
            if (hubModeMismatch(body.expected_hub_mode, this.deps.hubMode)) {
                ctx.json(409, { error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            const limit = boundedRequestLimit(body.limit, 5, 25);
            if (limit === undefined) {
                ctx.json(400, { error: 'invalid_limit' });
                return true;
            }
            const rawSignals = Array.isArray(body.signals) ? body.signals : body.signalsAny;
            const signalsAny = Array.isArray(rawSignals) ? rawSignals.filter((s) => typeof s === 'string') : undefined;
            const kind = assetKind(body.kind);
            const query = {
                ...(signalsAny && signalsAny.length > 0 ? { signalsAny } : {}),
                ...(typeof body.text === 'string' ? { text: body.text } : {}),
                ...(kind ? { kind } : {}),
                ...(typeof body.category === 'string' ? { category: body.category } : {}),
                ...(typeof body.gene === 'string' ? { gene: body.gene } : {}),
                limit: this.benchmark ? 25 : limit,
            };
            if (kind === 'AntiGene' && !this.assetStore) {
                this.respondAssetSearch(ctx, body, [], limit);
                return true;
            }
            if (kind === 'AntiGene') {
                const results = this.assetStore ? await this.assetStore.search(query) : [];
                this.respondAssetSearch(ctx, body, results, limit);
                return true;
            }
            if (this.hubAuthFailed()) {
                if (this.hubAuthFailurePolicy === 'deny') {
                    ctx.json(401, this.hubAuthFailureBody());
                    return true;
                }
                const results = await this.localSearchAssets(query);
                this.respondAssetSearch(ctx, body, results, limit, {
                    degraded: true,
                    local_fallback: true,
                    auth_status: HUB_AUTH_FAILED,
                    warning: HUB_AUTH_FAILURE_WARNING,
                });
                return true;
            }
            try {
                let remoteFailure;
                let authoritativeMiss = false;
                const nodeId = this.feedbackNodeId();
                const unfiltered = body.kind === undefined && body.category === undefined && body.gene === undefined;
                const wantsMiss = unfiltered && typeof body.bounty_session_id === 'string'
                    && !!body.bounty_session_id.trim() && body.bounty_session_id.length <= 128;
                const results = await this.searchAssets(query, (error) => {
                    remoteFailure = error;
                }, wantsMiss ? (miss) => { authoritativeMiss = miss; } : undefined);
                const missId = unfiltered && authoritativeMiss && results.length === 0
                    ? this.recordBountyMiss(body.bounty_session_id, query, nodeId) : undefined;
                this.respondAssetSearch(ctx, body, results, limit, remoteFailure === undefined ? (missId ? { bounty_miss_id: missId } : {}) : assetSearchDegradedResponse(remoteFailure));
            }
            catch (error) {
                if (isAuthLikeError(error)) {
                    this.markHubAuthFailed(error);
                    if (this.hubAuthFailurePolicy === 'deny') {
                        ctx.json(401, this.hubAuthFailureBody());
                        return true;
                    }
                    const results = await this.localSearchAssets(query);
                    this.respondAssetSearch(ctx, body, results, limit, {
                        degraded: true,
                        local_fallback: true,
                        auth_status: HUB_AUTH_FAILED,
                        warning: HUB_AUTH_FAILURE_WARNING,
                    });
                    return true;
                }
                const failure = classifyDiscoveryUpstreamError(error);
                if (failure) {
                    ctx.json(failure.status, failure.body);
                    return true;
                }
                throw error;
            }
            return true;
        }
        if (ctx.route === 'POST /recipe/search') {
            const body = (await ctx.readJson());
            if (hubModeMismatch(body.expected_hub_mode, this.deps.hubMode)) {
                ctx.json(409, { error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            const recipes = this.hub.recipes;
            if (!recipes) {
                ctx.json(501, { error: 'recipe_unsupported' });
                return true;
            }
            const limit = boundedRequestLimit(body.limit, 10, 50);
            if (limit === undefined) {
                ctx.json(400, { error: 'invalid_limit' });
                return true;
            }
            const hubOptions = recallHubOptions(body.timeout_ms);
            if (hubOptions === null) {
                ctx.json(400, { error: 'invalid_timeout_ms' });
                return true;
            }
            const q = [body.q, body.query, body.text].find((value) => typeof value === 'string' && value.trim().length > 0);
            const cursor = typeof body.cursor === 'string' && body.cursor.trim() ? body.cursor.trim() : undefined;
            const sort = typeof body.sort === 'string' && body.sort.trim() ? body.sort.trim() : undefined;
            const context = q ? recallContextOf(body.context) : undefined;
            const request = {
                ...(q ? { q } : {}),
                limit,
                ...(cursor ? { cursor } : {}),
                ...(sort ? { sort } : {}),
                ...(context ? { context } : {}),
            };
            let receipt;
            try {
                receipt = q ? await recipes.search(request, hubOptions) : await recipes.list(request, hubOptions);
            }
            catch (error) {
                const failure = classifyDiscoveryUpstreamError(error);
                if (!failure)
                    throw error;
                ctx.json(failure.status, failure.body);
                return true;
            }
            ctx.json(200, {
                recipes: receipt.recipes,
                ...(receipt.nextCursor ? { nextCursor: receipt.nextCursor } : {}),
                ...(receipt.hasMore !== undefined ? { hasMore: receipt.hasMore } : {}),
                ...(receipt.contextFit ? { context_fit: receipt.contextFit } : {}),
                query: body,
            });
            return true;
        }
        const recipeOperation = ctx.route.startsWith('POST /recipe/') ? ctx.route.slice('POST /recipe/'.length) : '';
        if (Object.hasOwn(hubNs.recipeExecutionSchemas, recipeOperation)) {
            const receipt = await invokeRecipeIpc(this.hub.recipes, this.recipeGovernance, recipeOperation, await ctx.readJson(), this.deps.hubMode);
            ctx.json(receipt.status, receipt.body);
            return true;
        }
        if (ctx.route === 'POST /asset/fetch') {
            const { decision_evidence: decisionEvidence, ...body } = (await ctx.readJson());
            if (reference.hasEvidenceMode(body)) {
                ctx.json(400, { error: 'use_reference_endpoint' });
                return true;
            }
            if (hubModeMismatch(body.expected_hub_mode, this.deps.hubMode)) {
                ctx.json(409, { error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            const ids = uniqueStrings([
                ...(Array.isArray(body.asset_ids) ? body.asset_ids : []),
                ...(typeof body.asset_id === 'string' ? [body.asset_id] : []),
            ]);
            if (this.benchmark && ids.length > 25) {
                ctx.json(400, { error: 'invalid_limit' });
                return true;
            }
            const hubOptions = recallHubOptions(body.timeout_ms);
            if (hubOptions === null) {
                ctx.json(400, { error: 'invalid_timeout_ms' });
                return true;
            }
            const recallText = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : undefined;
            const recallContext = recallContextOf(body.context);
            const recallSignals = Array.isArray(body.signals) ? body.signals.filter((s) => typeof s === 'string') : [];
            const recallByContent = ids.length === 0 && (recallText !== undefined || recallSignals.length > 0);
            const verification = decisionEvidence === undefined ? undefined : assetstore.evaluateRecallDecision(decisionEvidence);
            const localLimit = verification ? DECISION_LOCAL_RECALL_LIMIT : undefined;
            if (decisionEvidence !== undefined && (!verification || !recallByContent || recallText === undefined)) {
                ctx.json(400, { error: 'invalid_decision_evidence' });
                return true;
            }
            const authFailed = this.hubAuthFailed();
            if (authFailed && this.hubAuthFailurePolicy === 'deny') {
                ctx.json(401, this.hubAuthFailureBody());
                return true;
            }
            const reviewError = this.reviewFetchPreflightError();
            if (reviewError !== undefined) {
                ctx.json(200, {
                    assets: [], missing: ids, query: body, ...REVIEW_UNAVAILABLE_FETCH,
                    ...(recallByContent && this.assetStore ? { local_recall: { considered: 0, injected: 0, error: reviewError } } : {}),
                    ...(authFailed ? { local_fallback: true, auth_status: HUB_AUTH_FAILED, warning: HUB_AUTH_FAILURE_WARNING } : {}),
                });
                return true;
            }
            if (authFailed) {
                if (recallByContent) {
                    const local = await this.localRecall([recallText ?? '', ...recallSignals].join('\n'), body.project_dir, { limit: localLimit });
                    const admission = this.recallAdmission();
                    const assets = (local?.assets ?? []).filter((asset) => admission.retain(asset, 'qualified'));
                    ctx.json(200, {
                        ...this.qualifyFetch([], withinRecallLimit(assets, body.limit, admission.withheld), [], admission, local?.rawAssets, verification), query: body,
                        ...localRecallReport(local),
                        degraded: true, local_fallback: true, auth_status: HUB_AUTH_FAILED, warning: HUB_AUTH_FAILURE_WARNING,
                    });
                    return true;
                }
                const local = await this.localFetchAssets(ids);
                ctx.json(200, {
                    ...local,
                    query: body,
                    degraded: true,
                    local_fallback: true,
                    auth_status: HUB_AUTH_FAILED,
                    warning: HUB_AUTH_FAILURE_WARNING,
                });
                return true;
            }
            const reviewSender = this.feedbackNodeId();
            if (recallByContent) {
                const recalledPage = this.recallAssets({
                    ...(recallText !== undefined ? { text: recallText } : {}),
                    ...(recallText !== undefined && recallContext !== undefined ? { context: recallContext } : {}),
                    ...(recallSignals.length > 0 ? { signalsAny: recallSignals } : {}),
                    ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
                    ...(this.runsHubTrials() ? { trialCapable: true } : {}),
                }, hubOptions);
                const [recalled, local] = await Promise.all([
                    recalledPage,
                    this.localRecall([recallText ?? '', ...recallSignals].join('\n'), body.project_dir, { limit: localLimit, beforeFinish: recalledPage }),
                ]);
                const admission = this.recallAdmission();
                const { retain, withheld } = admission;
                const localAssets = withinRecallLimit((local?.assets ?? []).filter((asset) => retain(asset, 'qualified')), body.limit, withheld);
                const localRecall = localRecallReport(local);
                if (recalled === null) {
                    if (this.hubAuthFailurePolicy === 'deny') {
                        ctx.json(401, this.hubAuthFailureBody());
                        return true;
                    }
                    ctx.json(200, {
                        ...this.qualifyFetch([], localAssets, [], admission, local?.rawAssets, verification), query: body, ...localRecall,
                        degraded: true, local_fallback: true,
                        auth_status: HUB_AUTH_FAILED, warning: HUB_AUTH_FAILURE_WARNING,
                    });
                    return true;
                }
                if ('blocked' in recalled) {
                    ctx.json(200, { ...this.qualifyFetch([], localAssets, [], admission, local?.rawAssets, verification), query: body, ...localRecall, ...hubBlockedFallback(recalled.blocked) });
                    return true;
                }
                const recalledBy = recallText !== undefined ? 'text' : 'signals';
                if (recalled.confirmRequired) {
                    // Confirmation gates Hub credit spending; the caller's labelled local methods are free.
                    ctx.json(200, {
                        ...this.qualifyFetch([], localAssets, [], admission, local?.rawAssets, verification), query: body, recalled_by: recalledBy, ...localRecall,
                        confirm_required: true, credit_cost_preview: recalled.creditCostPreview,
                    });
                    return true;
                }
                const localIds = new Set(localAssets.map((asset) => asset.asset_id));
                const delivery = hubTrialDelivery(recalled);
                const remoteEligible = delivery.assets.filter((asset) => !localIds.has(asset.asset_id) && retain(asset, 'hub'));
                const trialGene = delivery.injected && !localIds.has(delivery.injected.asset.asset_id) && retain(delivery.injected.asset, 'hub')
                    ? delivery.injected : undefined;
                const merged = [...withinRecallLimit([...localAssets, ...remoteEligible], body.limit, withheld), ...(trialGene ? [trialGene.asset] : [])];
                const qualified = this.qualifyFetch([], merged, [], admission, local?.rawAssets, verification);
                if (trialGene && qualified.assets.includes(trialGene.asset)
                    && this.hubTrials?.injected(trialGene.asset.asset_id, trialGene.allocationId, new Date(this.now())) === false) {
                    qualified.assets = qualified.assets.filter(asset => asset !== trialGene.asset);
                }
                for (const asset of qualified.assets) {
                    if (!localIds.has(asset.asset_id))
                        this.rememberDeliveredReviewAsset(asset.asset_id, reviewSender);
                }
                const localComplete = !local || (!local.diagnostics.error && !local.diagnostics.truncated);
                const unfiltered = body.context === undefined && (body.limit === undefined || (Number.isSafeInteger(body.limit) && Number(body.limit) > 0));
                const missId = unfiltered && recalled.assets.length === 0 && recalled.verifiedMiss && localComplete
                    && !local?.assets.length && !withheld.size && !delivery.withheld
                    ? this.recordBountyMiss(body.bounty_session_id, { ...(recallText ? { text: recallText } : {}), signalsAny: recallSignals }, reviewSender) : undefined;
                ctx.json(200, {
                    ...qualified,
                    query: body,
                    recalled_by: recalledBy,
                    ...localRecall,
                    ...(delivery.withheld ? { trial_withheld: delivery.withheld } : {}),
                    ...(qualified.assets.length === 0 && recalled.bountyFallback ? { bounty_fallback: recalled.bountyFallback } : {}),
                    ...(missId ? { bounty_miss_id: missId } : {}),
                });
                return true;
            }
            const localHits = await Promise.all(ids.map((id) => (this.assetStore ? this.assetStore.get(id) : null)));
            const remote = await settledUnlessHubAuthFails(ids.map((id, index) => {
                const local = localHits[index] ?? null;
                return local || !this.remoteAssetById ? Promise.resolve(local) : this.remoteAssetById(id, hubOptions);
            }), (error) => this.markHubAuthFailed(error));
            if ('authFailure' in remote) {
                if (this.hubAuthFailurePolicy === 'deny') {
                    ctx.json(401, this.hubAuthFailureBody());
                    return true;
                }
                const local = await this.localFetchAssets(ids);
                ctx.json(200, {
                    ...local,
                    query: body,
                    degraded: true,
                    local_fallback: true,
                    auth_status: HUB_AUTH_FAILED,
                    warning: HUB_AUTH_FAILURE_WARNING,
                });
                return true;
            }
            // Judged id by id, so the batch order never changes the answer: any other failure fails the fetch, while ids
            // only an anti-abuse block refused are listed missing beside every asset the Hub did return.
            const rejected = remote.settled.filter((lookup) => lookup.status === 'rejected');
            const failure = rejected.find((lookup) => !isHubAntiAbuseBlock(lookup.reason));
            if (failure)
                throw failure.reason;
            const blocked = rejected.map((lookup) => hubAntiAbuseFailure(lookup.reason)).filter((block) => block !== undefined)
                .sort((a, b) => (b.body.retryAfterMs ?? 0) - (a.body.retryAfterMs ?? 0))[0];
            const assets = [];
            const hubDeliveries = new Set();
            const missing = [];
            const admission = this.recallAdmission();
            ids.forEach((id, index) => {
                const lookup = remote.settled[index];
                const got = lookup?.status === 'fulfilled' ? lookup.value : null;
                if (assetMatchesId(got, id)) {
                    const asset = hubNs.enrichCapsuleForStepRecall(got);
                    if (admission.retain(asset, localHits[index] ? 'local' : 'hub')) {
                        assets.push(asset);
                        if (!localHits[index])
                            hubDeliveries.add(asset);
                        return;
                    }
                }
                missing.push(id);
            });
            const qualified = this.qualifyFetch(ids, assets, missing, admission);
            for (const asset of qualified.assets) {
                if (hubDeliveries.has(asset))
                    this.rememberDeliveredReviewAsset(asset.asset_id, reviewSender);
            }
            ctx.json(200, { ...qualified, query: body, ...(blocked ? hubBlockedFallback(blocked) : {}) });
            return true;
        }
        if (ctx.route === 'POST /asset/submit') {
            const body = asRecord(await ctx.readJson());
            if (hubModeMismatch(body['expected_hub_mode'], this.deps.hubMode)) {
                ctx.json(409, { stored: false, error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            const bundle = normalizeAssetSubmitBundle(body);
            const legacyAssetId = typeof body['asset_id'] === 'string' && body['asset_id'].trim()
                ? body['asset_id'].trim()
                : undefined;
            if (!bundle && !legacyAssetId) {
                ctx.json(400, { error: 'assets or asset_id is required' });
                return true;
            }
            let outboundBundle = bundle;
            if (!outboundBundle && legacyAssetId) {
                if (!this.assetStore) {
                    ctx.json(503, { error: 'asset_store_unavailable' });
                    return true;
                }
                const resolved = await this.assetStore.get(legacyAssetId);
                if (!resolved) {
                    ctx.json(404, { error: 'asset_not_found', asset_id: legacyAssetId });
                    return true;
                }
                outboundBundle = [resolved];
            }
            if (outboundBundle && outboundBundle.length > MAX_ASSET_SUBMIT_ITEMS) {
                ctx.json(400, { error: `asset submit accepts at most ${MAX_ASSET_SUBMIT_ITEMS} items` });
                return true;
            }
            const scopeError = outboundBundle && await this.publicationScopeError(outboundBundle);
            if (scopeError) {
                ctx.json(scopeError === 'project_bound_asset' ? 422 : 503, { error: scopeError, stored: false, queued: false });
                return true;
            }
            const requestedMode = ctx.url.searchParams.get('mode');
            const mode = requestedMode ?? (bundle ? 'sync' : 'async');
            if (mode !== 'sync' && mode !== 'async') {
                ctx.json(400, { error: 'mode must be sync or async' });
                return true;
            }
            if (this.hubAuthFailed()) {
                ctx.json(401, this.hubAuthFailureBody({ publish_status: 'failed', queued: false, stored: false }));
                return true;
            }
            if (mode === 'sync') {
                if (!bundle) {
                    ctx.json(400, { error: 'mode=sync requires a full asset bundle' });
                    return true;
                }
                if (body['publish_receipt'] !== undefined) {
                    try {
                        this.publishBindingLedger.verify(outboundBundle, body['publish_receipt']);
                    }
                    catch {
                        ctx.json(422, { error: 'publish_binding_invalid', stored: false, queued: false });
                        return true;
                    }
                }
                await this.publishAssetSubmitSynchronously(ctx, outboundBundle, hubNs.recipeComposeRequested(body), recipeComposeMetadataFromBody(body));
                return true;
            }
            let publishReceipt;
            try {
                publishReceipt = this.publishBindingLedger.verify(outboundBundle, body['publish_receipt']);
            }
            catch {
                ctx.json(422, { error: 'publish_binding_invalid', stored: false, queued: false });
                return true;
            }
            const payload = {
                assets: outboundBundle,
                ...(publishReceipt ? { publish_receipt: publishReceipt } : {}),
                compose_recipe: hubNs.recipeComposeRequested(body),
                ...recipeComposeMetadataFromBody(body),
                [OUTBOUND_HUB_MODE_FIELD]: this.currentHubMode(),
            };
            const requestId = typeof body['request_id'] === 'string' && ASYNC_ASSET_SUBMIT_REQUEST_ID.test(body['request_id'])
                ? body['request_id']
                : undefined;
            delete payload['request_id'];
            const runtimeNamespace = this.deps.runtimeNamespace ?? 'default';
            const stableId = requestId ? asyncAssetSubmitEnvelopeId(runtimeNamespace, requestId) : undefined;
            const env = mailbox.createEnvelope({
                ...(stableId ? { id: stableId, idempotencyKey: stableId } : {}),
                type: 'asset_submit',
                payload,
                runtimeNamespace,
                now: ctx.now,
            });
            const r = this.store.send(env);
            this.recordPublishingParents(outboundBundle);
            if (r.stored)
                this.notifyNewOutbound();
            ctx.json(202, {
                id: env.id,
                message_id: env.id,
                receiptId: r.receiptId,
                status: 'pending',
                publish_status: 'pending',
                queued: true,
                stored: r.stored,
            });
            return true;
        }
        if (ctx.route === 'POST /asset/submit-candidate') {
            await this.submitDraftCandidate(ctx, asRecord(await ctx.readJson()));
            return true;
        }
        if (ctx.route === 'POST /asset/validate') {
            // Pre-publish dry-run against the hub's quality + content-safety gate (nothing stored, no credits).
            // Same {assets:[…]} bundle shape as /asset/submit; the adapter wraps it in a GEP-A2A envelope.
            const body = (await ctx.readJson());
            if (hubModeMismatch(body.expected_hub_mode, this.deps.hubMode)) {
                ctx.json(409, { valid: false, error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            const bundle = Array.isArray(body.assets)
                ? body.assets.filter((a) => Boolean(a && typeof a === 'object'))
                : (body.asset && typeof body.asset === 'object' && !Array.isArray(body.asset) ? [body.asset] : []);
            if (bundle.length === 0) {
                ctx.json(400, { valid: false, error: 'assets or asset is required' });
                return true;
            }
            const scopeError = await this.publicationScopeError(bundle);
            if (scopeError) {
                ctx.json(200, { valid: false, reason: scopeError });
                return true;
            }
            const sanitized = hubNs.sanitizeBundle(bundle, { env: typeof process !== 'undefined' ? process.env : {} });
            if (sanitized.blocked) {
                ctx.json(200, { valid: false, reason: 'leak_blocked' });
                return true;
            }
            if (!this.validator) {
                ctx.json(200, validatorUnavailableReceipt(body.validator_nonce));
                return true;
            }
            try {
                ctx.json(200, configuredValidationReceipt(await this.validator.validate(sanitized.bundle)));
            }
            catch (e) {
                ctx.json(200, configuredValidationReceipt({ valid: false, reason: errorMessage(e) }));
            }
            return true;
        }
        if (ctx.route === 'POST /asset/trial-control') {
            ctx.json(...(await this.recordTrialControl(await ctx.readJson())));
            return true;
        }
        if (ctx.route === 'POST /asset/reuse-result') {
            const body = await ctx.readJson();
            const input = asRecord(body);
            if (hubModeMismatch(input['expected_hub_mode'], this.deps.hubMode)) {
                ctx.json(409, { recorded: false, error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            const expectedDestination = input['expected_hub_destination_id'];
            const privateFeedback = this.deps.hubMode === 'private';
            const boundFeedback = isPrivateBoundReuseFeedback(this.deps.boundReuseFeedback)
                ? this.deps.boundReuseFeedback : undefined;
            // Legacy direct/MCP reports remain on their established reporter. Durable
            // autoexec reports carry an expectation and may never fall through to it.
            if (expectedDestination !== undefined && (!privateFeedback || this.shadowMode || !boundFeedback)) {
                ctx.json(409, { recorded: false, error: 'proxy_hub_destination_mismatch' });
                return true;
            }
            let adapterDestination;
            if (expectedDestination !== undefined) {
                let currentDestination;
                try {
                    adapterDestination = privateFeedback && !this.shadowMode
                        ? boundFeedback?.feedbackDestinationId() : undefined;
                    currentDestination = privateFeedbackDestinationId(adapterDestination, this.feedbackNodeId(), this.deps.runtimeNamespace ?? 'default');
                }
                catch { /* Missing identity must reject a destination-bound send. */ }
                if (typeof expectedDestination !== 'string' || expectedDestination !== currentDestination) {
                    ctx.json(409, { recorded: false, error: 'proxy_hub_destination_mismatch' });
                    return true;
                }
            }
            if (!reference.isExecutionEligible(body, this.referenceStore?.scope)) {
                ctx.json(200, { recorded: false, reason: 'reference_not_execution_evidence' });
                return true;
            }
            const parsed = parseReuseResultReport(body);
            if ('error' in parsed) {
                ctx.json(400, { recorded: false, error: parsed.error });
                return true;
            }
            // A validation_error would tell older clients to drop the opt-out and retry the original success.
            if (hubNs.reuseEvidenceDisposition(parsed.report.outcome, parsed.report.evidence) === 'conflict') {
                ctx.json(200, { recorded: false, terminal: true, reason: 'unused_reuse_conflict' });
                return true;
            }
            const local = isObservedCheckEvidence(parsed.report.evidence) && this.assetStore
                ? await recordObservedReuse(this.assetStore, parsed.report.assetId, parsed.report.taskId, parsed.report.outcome === 'success').catch(() => 'failed')
                : undefined;
            if (expectedDestination === undefined && !this.reuseResultReporter) {
                ctx.json(200, { recorded: false, reason: 'reuse_result_not_configured', ...(local ? { local } : {}) });
                return true;
            }
            try {
                const receipt = expectedDestination !== undefined
                    ? proxyReuseReceipt(await boundFeedback.recordReuseResultBound(parsed.report, adapterDestination))
                    : await this.relayReuseResult(parsed.report, parsed.platform);
                this.afterReuseResultRecorded(parsed.report, receipt, expectedDestination);
                ctx.json(200, receipt);
            }
            catch (e) {
                const rejection = terminalHubRejection(e);
                if (rejection) {
                    ctx.json(200, { recorded: false, terminal: true, ...rejection });
                }
                else {
                    // An adapter exception is not a Hub acknowledgement, even when its text matches one.
                    const reason = safeDaemonErrorMessage(e, MAX_PROXY_TICK_ERROR_LENGTH);
                    ctx.json(200, { recorded: false, reason: reason === 'duplicate_report' ? 'reuse_receipt_unconfirmed' : reason });
                }
            }
            return true;
        }
        if (ctx.route === 'POST /asset/authorize-publish') {
            const body = asRecord(await ctx.readJson());
            if (hubModeMismatch(body['expected_hub_mode'], this.deps.hubMode)) {
                ctx.json(409, { error: 'proxy_hub_mode_mismatch', binding_verified: false });
                return true;
            }
            if (ctx.signal?.aborted || this.publishAbortController.signal.aborted) {
                ctx.json(503, { ok: false, error: 'publish_binding_aborted', binding_verified: false, stored: false, queued: false });
                return true;
            }
            try {
                if (!Array.isArray(body['assets']) || body['assets'].length === 0 || body['assets'].length > MAX_ASSET_SUBMIT_ITEMS) {
                    throw new Error('publish_binding_invalid_bundle');
                }
                const bundle = body['assets'].map((asset) => {
                    const normalized = assetstore.normalizeForPut(asset);
                    // SDK 检查不包含本地 Gene 注解；ledger 仍绑定未删减的完整规范化记录。
                    if (!normalized.verified || !wire.validateWireDeep(normalized.record.type === 'Gene' ? wire.stripGeneHints(normalized.record) : normalized.record).ok) {
                        throw new Error('publish_binding_invalid_bundle');
                    }
                    return normalized.record;
                });
                const scopeError = await this.publicationScopeError(bundle);
                if (scopeError) {
                    ctx.json(scopeError === 'project_bound_asset' ? 422 : 503, { ok: false, error: scopeError, binding_verified: false });
                    return true;
                }
                const authorization = this.publishBindingLedger.verify(bundle);
                // binding_exempt 只表示 ledger 按 parent 规则放行，不是宿主执行回执。
                ctx.json(200, { ok: true, binding_verified: authorization !== undefined,
                    binding_exempt: authorization === undefined && this.publishBindingLedger.authorizesByParentBinding(bundle),
                    binding_required: hubNs.requiresPublishBinding(bundle), bundle_digest: hubNs.publishBundleDigest(bundle) });
            }
            catch {
                ctx.json(422, { ok: false, error: 'publish_binding_invalid', binding_verified: false, stored: false, queued: false });
            }
            return true;
        }
        if (ctx.route === 'POST /asset/reverify') {
            const body = asRecord(await ctx.readJson());
            let stored = false;
            let bindingRegistered = false;
            let sourceAssetIds = [];
            let assetIds = [];
            const safeIds = (ids) => ids.slice(0, 2).filter((id) => /^sha256:[0-9a-f]{64}$/.test(id));
            const fail = (status, error) => {
                if (!ctx.signal?.aborted)
                    ctx.json(status, {
                        ok: false, error, publishable: false, stored, queued: false,
                        binding_registered: bindingRegistered, source_asset_ids: sourceAssetIds, asset_ids: assetIds,
                    });
                return true;
            };
            if (hubModeMismatch(body['expected_hub_mode'], this.deps.hubMode)) {
                return fail(409, 'proxy_hub_mode_mismatch');
            }
            if (Object.keys(body).some((key) => !['assets', 'persist', 'expected_hub_mode'].includes(key))
                || (body['persist'] !== undefined && typeof body['persist'] !== 'boolean')) {
                return fail(422, 'publish_reverification_invalid_options');
            }
            if (!Array.isArray(body['assets']))
                return fail(422, 'publish_reverification_pair_required');
            if (!this.deps.publishExecutionVerifier)
                return fail(409, 'publish_reverification_unavailable');
            const signal = AbortSignal.any([this.publishAbortController.signal, ...(ctx.signal ? [ctx.signal] : [])]);
            if (signal.aborted)
                return fail(503, 'publish_reverification_aborted');
            if (body['persist'] === true && typeof this.assetStore?.putBundle !== 'function') {
                return fail(422, 'bundle_persistence_unsupported');
            }
            const sanitizeEnv = this.deps.publishSanitizeEnv ?? process.env;
            let candidate;
            try {
                candidate = hubNs.preparePublishReverification(body['assets'], sanitizeEnv);
            }
            catch (error) {
                return fail(422, error instanceof Error && /^publish_reverification_[a-z_]{1,70}$/.test(error.message)
                    ? error.message : 'publish_reverification_invalid_wire');
            }
            sourceAssetIds = safeIds(candidate.sourceAssetIds);
            const request = hubNs.createPublishVerificationRequest(candidate.input, candidate.validation, this.publishBindingLedger.runtimeDomain, randomUUID());
            const verified = verifiedOnly(await verificationOutcome(this.deps.publishExecutionVerifier, { validation: candidate.validation, verification_request: Object.freeze(request) }, candidate.validation, this.deps.publishExecutionVerifierTimeoutMs, [signal]));
            if (signal.aborted)
                return fail(503, 'publish_reverification_aborted');
            if (!verified)
                return fail(422, 'publish_reverification_execution_failed');
            try {
                const result = hubNs.completePublishReverification(candidate, verified, sanitizeEnv, hubNs.currentRequestClient());
                assetIds = safeIds(result.assets.map((asset) => asset.asset_id));
                // 登记与资产持久化是独立状态，写入抛错后不得声称没有副作用或撤销合法回执。
                bindingRegistered = null;
                this.publishBindingLedger.register(result.publish_receipt, result.assets);
                bindingRegistered = true;
                if (signal.aborted)
                    return fail(503, 'publish_reverification_aborted');
                if (body['persist'] === true) {
                    stored = null;
                    await this.assetStore.putBundle(result.assets);
                    stored = true;
                }
                if (signal.aborted)
                    return fail(503, 'publish_reverification_aborted');
                this.publishBindingLedger.verify(result.assets, result.publish_receipt);
                ctx.json(200, { ok: true, status: 'reverified', ...result, stored, binding_registered: bindingRegistered, queued: false, publishable: true });
                return true;
            }
            catch (error) {
                return fail(422, error instanceof Error && /^publish_reverification_[a-z_]{1,70}$/.test(error.message)
                    ? error.message : 'publish_reverification_failed');
            }
        }
        if (ctx.route === 'POST /conversation/distill') {
            const body = (await ctx.readJson());
            const publishRequested = body['publish'] === true;
            const abortPublish = () => {
                if (ctx.signal?.aborted)
                    return true;
                if (!this.publishAbortController.signal.aborted)
                    return false;
                // 守护进程停止时仍需结束开放的响应，否则 IPC server.close() 会等待该连接而无法完成停机。
                if (!ctx.res.destroyed && !ctx.res.writableEnded) {
                    // 'blocked' (not 'failed'): the request was never queued, it was intercepted by
                    // shutdown; the 503 + error field already explains why.
                    ctx.json(503, { error: 'proxy_shutting_down', publish_status: 'blocked', queued: false });
                }
                return true;
            };
            if (hubModeMismatch(body.expected_hub_mode, this.deps.hubMode)) {
                ctx.json(409, { error: 'proxy_hub_mode_mismatch' });
                return true;
            }
            // 请求已取消时禁止继续生成或持久化发布草稿，避免把取消前的陈旧状态留下。
            if (publishRequested && abortPublish())
                return true;
            const verifiedExecution = publishRequested
                ? verifiedOnly(await verificationAfterPreflight(this.deps.publishExecutionVerifier, body, this.deps.publishExecutionVerifierTimeoutMs, [this.publishAbortController.signal, ...(ctx.signal ? [ctx.signal] : [])], this.publishBindingLedger.runtimeDomain))
                : undefined;
            if (publishRequested && abortPublish())
                return true;
            let observedChecks;
            const requestClient = hubNs.currentRequestClient();
            const distill = await hubNs.distillConversation(body, {
                ...(requestClient ? { client: requestClient } : {}),
                ...(this.deps.evolverVersion ? { coreVersion: this.deps.evolverVersion } : {}),
                onObservedValidationPlan: (checks) => { observedChecks = checks; },
                // 调用方明确要求持久化时，即使发布被证据或质量闸门拦截，也保留可审查草稿；永不因此进入队列。
                persist: body.persist === true,
                store: this.assetStore,
                ...(verifiedExecution ? { verifiedExecution } : {}),
                registerPublishReceipt: (receipt, bundle) => this.publishBindingLedger.register(receipt, bundle),
                authorizeAtomicPublishReceipt: (receipt, bundle) => this.publishBindingLedger.stageAtomic(receipt, bundle),
                recoverAtomicPublishReceipt: (bundle, verified) => this.publishBindingLedger.recoverAtomic(bundle, verified),
                ...(publishRequested ? { publishSignal: AbortSignal.any([this.publishAbortController.signal, ...(ctx.signal ? [ctx.signal] : [])]) } : {}),
                ...(this.deps.publishSanitizeEnv ? { publishSanitizeEnv: this.deps.publishSanitizeEnv } : {}),
            });
            if (publishRequested && abortPublish())
                return true;
            this.distillOutcomes?.record(distillOutcomeOf(distill, new Date(this.now())));
            if (!distill.ok) {
                ctx.json(200, {
                    ...distill,
                    queued: false,
                    submission: null,
                    publish_status: publishRequested ? 'blocked' : 'not_requested',
                });
                return true;
            }
            if (!publishRequested && distill.status === 'stored')
                this.trackStoredDraft(body, distill.gene, distill.capsule, observedChecks);
            let submission = null;
            if (publishRequested) {
                if (abortPublish())
                    return true;
                // 未达到可复用质量阈值的蒸馏结果仍可作为有用草稿，
                // 但不得进入出站发布队列。安全与内容完整性闸门保持严格，质量负责晋级。
                if (distill.publishable !== true) {
                    const reason = distill.quality.ok && verifiedExecution === undefined ? 'execution_evidence' : 'quality_gate';
                    ctx.json(200, {
                        ...distill,
                        queued: false,
                        submission: null,
                        publish_blocked: reason,
                        publish_status: 'blocked',
                    });
                    return true;
                }
                // 已知 Hub 凭据撤销时不入队：与 /asset/submit 的撤销门同构，
                // 避免 envelope 以不消耗 attempts 的 defer 无限期重试。
                if (this.hubAuthFailed()) {
                    ctx.json(401, this.hubAuthFailureBody({ publish_status: 'failed', queued: false, stored: false }));
                    return true;
                }
                if (!distill.event) {
                    ctx.json(422, { error: 'publish_event_missing', stored: false, queued: false });
                    return true;
                }
                if (!distill.publish_receipt) {
                    ctx.json(422, { error: 'publish_binding_missing', stored: false, queued: false });
                    return true;
                }
                const queued = this.enqueueDistillPublication(body, { ...distill, event: distill.event, publish_receipt: distill.publish_receipt }, ctx.now);
                if (!queued) {
                    const code = hubNs.ATOMIC_DISTILL_SUBMISSION_CONFLICT;
                    ctx.json(409, { error: code, code, publish_status: 'blocked', queued: false, retryable: false });
                    return true;
                }
                submission = queued;
            }
            ctx.json(200, {
                ...distill,
                queued: submission !== null,
                submission,
                publish_status: publishRequested ? 'queued' : 'not_requested',
            });
            return true;
        }
        if (ctx.route === 'POST /agent/search') {
            const body = asRecord(await ctx.readJson());
            const directory = this.deps.hub.agentDirectory ?? hubNs.unsupportedAgentDirectoryCapability();
            const parsed = parseAgentSearchRequest(body);
            if (!parsed.ok) {
                respondAgentDirectory(ctx, parsed);
                return true;
            }
            try {
                const result = await directory.search(parsed.value);
                respondAgentDirectory(ctx, result);
            }
            catch (error) {
                const failure = classifyDiscoveryUpstreamError(error);
                if (!failure)
                    throw error;
                ctx.json(failure.status, failure.body);
            }
            return true;
        }
        if (ctx.route === 'POST /agent/profile') {
            const body = asRecord(await ctx.readJson());
            const directory = this.deps.hub.agentDirectory ?? hubNs.unsupportedAgentDirectoryCapability();
            let agentId;
            let timeoutMs;
            try {
                agentId = hubNs.normalizeAgentId(typeof body['agent_id'] === 'string' ? body['agent_id'] : '');
                timeoutMs = hubNs.normalizeAgentDirectoryTimeout(typeof body['timeout_ms'] === 'number' ? body['timeout_ms'] : undefined);
            }
            catch (error) {
                respondAgentDirectory(ctx, invalidAgentDirectoryRequest(error));
                return true;
            }
            try {
                const result = await directory.getProfile(agentId, { timeoutMs });
                respondAgentDirectory(ctx, result);
            }
            catch (error) {
                const failure = classifyDiscoveryUpstreamError(error);
                if (!failure)
                    throw error;
                ctx.json(failure.status, failure.body);
            }
            return true;
        }
        if (ctx.route === 'POST /agent/discover') {
            const body = asRecord(await ctx.readJson());
            const directory = this.deps.hub.agentDirectory ?? hubNs.unsupportedAgentDirectoryCapability();
            let request;
            try {
                request = hubNs.normalizeAgentTaskDiscoveryRequest({
                    title: typeof body['title'] === 'string' ? body['title'] : '',
                    ...(typeof body['description'] === 'string' ? { description: body['description'] } : {}),
                    ...(Array.isArray(body['signals']) ? { signals: body['signals'] } : {}),
                    ...(typeof body['availability'] === 'string' ? { availability: body['availability'] } : {}),
                    ...(typeof body['sort'] === 'string' ? { sort: body['sort'] } : {}),
                    ...(typeof body['order'] === 'string' ? { order: body['order'] } : {}),
                    ...(typeof body['cursor'] === 'string' ? { cursor: body['cursor'] } : {}),
                    ...(typeof body['limit'] === 'number' ? { limit: body['limit'] } : {}),
                    ...(typeof body['timeout_ms'] === 'number' ? { timeoutMs: body['timeout_ms'] } : {}),
                });
            }
            catch (error) {
                respondAgentDirectory(ctx, invalidAgentDirectoryRequest(error));
                return true;
            }
            try {
                const result = await directory.discoverForTask(request);
                respondAgentDirectory(ctx, result);
            }
            catch (error) {
                const failure = classifyDiscoveryUpstreamError(error);
                if (!failure)
                    throw error;
                ctx.json(failure.status, failure.body);
            }
            return true;
        }
    }
    async searchAssets(query, onRemoteFailure, onAuthoritativeMiss) {
        const limit = Math.max(1, Math.min(Number(query.limit ?? 5), 25));
        const local = this.assetStore ? await this.assetStore.search(query) : [];
        if (query.kind === 'AntiGene')
            return local.slice(0, limit);
        const localSafe = local.filter((asset) => asset.type !== 'AntiGene');
        let remote;
        try {
            const result = await this.searchRemoteAssets(query, limit, onAuthoritativeMiss !== undefined);
            remote = result.value;
            onAuthoritativeMiss?.(!!result.verifiedMiss && result.verifiedMiss.nodeId === this.feedbackNodeId());
        }
        catch (error) {
            if (isAuthLikeError(error))
                throw error;
            if (localSafe.length === 0)
                throw error;
            if (onRemoteFailure && classifyDiscoveryUpstreamError(error)?.body.retryable !== true)
                throw error;
            onRemoteFailure?.(error);
            remote = [];
        }
        reference.assertExecutionEligible(remote, this.referenceStore?.scope);
        if (localSafe.length === 0)
            return remote.slice(0, limit);
        if (remote.length === 0)
            return localSafe.slice(0, limit);
        const seen = new Set();
        const out = [];
        // Keep proxy-backed PHub reuse visible even when the local asset cache has hits.
        for (const asset of [...remote, ...localSafe]) {
            if (seen.has(asset.asset_id))
                continue;
            seen.add(asset.asset_id);
            out.push(asset);
            if (out.length >= limit)
                break;
        }
        return out;
    }
    async searchRemoteAssets(query, limit, needsFreshMiss) {
        const key = assetSearchCacheKey(this.deps.runtimeNamespace, query, limit);
        const now = this.now();
        const cached = this.assetSearchCache.get(key);
        if (cached && cached.expiresAt > now && (!needsFreshMiss || cached.value.length > 0))
            return cached;
        if (now < this.assetSearchCooldownUntil) {
            if (cached && cached.staleUntil > now)
                return { value: cached.value };
            if (cached)
                this.assetSearchCache.delete(key);
            throw new HubClientError(429, { error: 'rate_limited', source: 'asset_search_client_cooldown' }, this.assetSearchCooldownUntil - now);
        }
        const inflight = this.assetSearchInflight.get(key);
        if (inflight)
            return inflight;
        const request = (async () => {
            try {
                const nodeId = this.feedbackNodeId();
                const page = this.deps.hub.searchPage
                    ? await this.deps.hub.searchPage(query) : { assets: await this.deps.hub.search(query) };
                const result = { value: page.assets.filter((asset) => asset.type !== 'AntiGene').slice(0, limit),
                    ...(page.verifiedMiss === true && page.assets.length === 0 && nodeId === this.feedbackNodeId() ? { verifiedMiss: { nodeId } } : {}) };
                this.cacheRemoteAssetSearch(key, result, this.now());
                return result;
            }
            catch (error) {
                const retryAfterMs = assetSearchRetryAfterMs(error, this.assetSearchCacheTtlMs);
                if (retryAfterMs !== undefined) {
                    const rateLimitedAt = this.now();
                    this.assetSearchCooldownUntil = Math.max(this.assetSearchCooldownUntil, rateLimitedAt + retryAfterMs);
                    const stale = this.assetSearchCache.get(key);
                    if (stale && stale.staleUntil > rateLimitedAt)
                        return { value: stale.value };
                }
                throw error;
            }
        })();
        this.assetSearchInflight.set(key, request);
        const clearInflight = () => {
            if (this.assetSearchInflight.get(key) === request)
                this.assetSearchInflight.delete(key);
        };
        void request.then(clearInflight, clearInflight);
        return request;
    }
    cacheRemoteAssetSearch(key, result, now) {
        if (this.assetSearchCache.size >= this.assetSearchCacheMax && !this.assetSearchCache.has(key)) {
            const oldest = this.assetSearchCache.keys().next().value;
            if (oldest !== undefined)
                this.assetSearchCache.delete(oldest);
        }
        this.assetSearchCache.delete(key);
        this.assetSearchCache.set(key, {
            value: result.value,
            expiresAt: now + this.assetSearchCacheTtlMs,
            staleUntil: now + this.assetSearchCacheTtlMs + this.assetSearchStaleGraceMs,
        });
    }
    /** A stored draft goes to the Hub's trial as Gene + a no-claim Capsule; its own trace never leaves this node. */
    async submitDraftCandidate(ctx, body) {
        if (hubModeMismatch(body['expected_hub_mode'], this.deps.hubMode))
            return ctx.json(409, { error: 'proxy_hub_mode_mismatch' });
        let pair;
        try {
            pair = hubNs.draftPairOf(body['assets']);
        }
        catch {
            return ctx.json(422, { error: 'candidate_submit_invalid', publish_status: 'failed', queued: false });
        }
        const refusal = await this.draftCandidateRefusal(pair);
        if (refusal)
            return ctx.json(refusal.status, { error: refusal.error, publish_status: 'failed', queued: false });
        if (this.hubAuthFailed())
            return ctx.json(401, this.hubAuthFailureBody({ publish_status: 'failed', queued: false, stored: false }));
        if (ctx.signal?.aborted || this.publishAbortController.signal.aborted) {
            return ctx.json(503, { error: 'proxy_shutting_down', publish_status: 'failed', queued: false });
        }
        const candidate = hubNs.candidateCapsuleOf(pair);
        const envelope = this.createSynchronousAssetSubmitEnvelope([pair.gene, candidate], 'draft_candidate', ctx.now);
        this.writeSynchronousAssetSubmitOutcome(ctx, await this.publishSynchronousBundle(envelope), { message_id: envelope.id, candidate_capsule_id: candidate.asset_id });
    }
    async draftCandidateRefusal({ gene, capsule }) {
        if (!this.assetStore)
            return { status: 503, error: 'asset_store_unavailable' };
        const stored = await Promise.all([this.assetStore.get(gene.asset_id), this.assetStore.get(capsule.asset_id)]);
        if (stored.some((record) => !record))
            return { status: 404, error: 'candidate_draft_not_stored' };
        if (hubNs.isProjectBoundGene(gene))
            return { status: 422, error: 'candidate_project_bound' };
        const retracted = [gene, capsule].some((asset) => this.sourceReview?.get(asset.asset_id)?.state === 'rejected');
        return retracted ? { status: 409, error: 'candidate_draft_retracted' } : undefined;
    }
    async publishAssetSubmitSynchronously(ctx, items, composeRecipe = true, composeMeta = {}) {
        const abortSynchronousPublish = () => {
            if (ctx.signal?.aborted)
                return true;
            if (!this.publishAbortController.signal.aborted)
                return false;
            if (!ctx.res.destroyed && !ctx.res.writableEnded) {
                ctx.json(503, { error: 'proxy_shutting_down', publish_status: 'failed', queued: false });
            }
            return true;
        };
        const classified = classifySynchronousAssetSubmit(items);
        if (!classified.ok) {
            ctx.json(422, { error: classified.error, code: 'invalid_asset_submit' });
            return;
        }
        if (classified.kind === 'wire') {
            if (abortSynchronousPublish())
                return;
            const envelope = this.createSynchronousAssetSubmitEnvelope(classified.bundle, undefined, ctx.now, composeRecipe, composeMeta);
            this.writeSynchronousAssetSubmitOutcome(ctx, await this.publishSynchronousBundle(envelope));
            return;
        }
        const results = [];
        for (const item of classified.items) {
            const converted = await convertLegacyLooseAsset(item, this.deps.publishExecutionVerifier, this.deps.publishExecutionVerifierTimeoutMs, this.publishBindingLedger, this.deps.publishSanitizeEnv, ctx.signal, this.publishAbortController.signal);
            if (!converted.ok) {
                results.push({ ok: false, error: converted.error, statusCode: 422 });
                continue;
            }
            if (abortSynchronousPublish())
                return;
            const envelope = this.createSynchronousAssetSubmitEnvelope(converted.bundle, 'v1_loose_asset_compat', ctx.now, composeRecipe, composeMeta);
            const outcome = await this.publishSynchronousBundle(envelope);
            if (outcome.kind === 'accepted') {
                const receipt = outcome.receipt;
                const publishedIds = submittedAssetIds(receipt, converted.bundle);
                results.push({
                    ok: true,
                    gene_asset_id: publishedIds[0],
                    capsule_asset_id: publishedIds[1],
                    response: receipt,
                });
            }
            else if (outcome.kind === 'failed') {
                results.push({
                    ok: false,
                    error: String(outcome.body['error']),
                    statusCode: outcome.statusCode,
                    ...(typeof outcome.body['reason'] === 'string' ? { reason: outcome.body['reason'] } : {}),
                });
            }
            else {
                results.push({
                    ok: false,
                    error: 'publish_pending',
                    statusCode: 202,
                    reason: `durable recovery pending (${outcome.messageId})`,
                });
            }
        }
        const summary = summarizeLegacySynchronousResults(results);
        ctx.json(200, {
            published: results.filter((result) => result.ok).length,
            total: results.length,
            results,
            publish_status: summary.publishStatus,
            queued: summary.queued,
        });
    }
    createSynchronousAssetSubmitEnvelope(bundle, source, now, composeRecipe = true, composeMeta = {}) {
        const canonicalBundle = [...bundle].sort(compareSynchronousAssetSubmitAssets);
        const publishReceipt = this.publishBindingLedger.verify(canonicalBundle);
        const runtimeNamespace = this.deps.runtimeNamespace ?? 'default';
        const idempotencyKey = synchronousAssetSubmitKey(this.synchronousAssetSubmitScope, runtimeNamespace, this.currentHubMode(), canonicalBundle);
        return mailbox.createEnvelope({
            id: `compat:asset_submit:${idempotencyKey.slice(SYNC_ASSET_SUBMIT_PREFIX.length)}`,
            type: 'asset_submit',
            payload: {
                ...(source ? { source } : {}),
                assets: canonicalBundle,
                ...(publishReceipt ? { publish_receipt: publishReceipt } : {}),
                compose_recipe: composeRecipe,
                ...composeMeta,
                [OUTBOUND_HUB_MODE_FIELD]: this.currentHubMode(),
            },
            idempotencyKey,
            runtimeNamespace,
            now,
        });
    }
    composeRecipeAfterAcceptedSubmit(envelope) {
        if (envelope.type !== 'asset_submit')
            return;
        const key = envelope.idempotencyKey || envelope.id;
        if (this.recipeComposeStarted.has(key))
            return;
        this.recipeComposeStarted.add(key);
        void hubNs.composeRecipeAfterAssetPublish(this.hub, asRecord(envelope.payload)).catch(() => { });
    }
    /**
     * 记住本节点已发布的 Gene：之后单独发布引用它的 Capsule 时，parent 有本机发布事实可查。
     * 只在 Hub 接受发布后登记；本机记账失败不得让已接受的发布变成失败。
     */
    recordPublishedParents(envelope, result) {
        try {
            if (envelope.type !== 'asset_submit')
                return;
            const receipt = asRecord(result);
            if (receipt['status'] !== 'accepted')
                return;
            const { assets } = hubNs.splitAssetSubmitPayload(envelope.payload);
            const publishedIds = Array.isArray(receipt['submittedAssetIds']) ? receipt['submittedAssetIds'] : [];
            assets.forEach((asset, index) => {
                const publishedId = typeof publishedIds[index] === 'string' ? publishedIds[index] : undefined;
                this.publishBindingLedger.recordPublishedParent(asset, publishedId);
            });
        }
        catch { /* best-effort: a local bookkeeping failure must not fail an accepted publish */ }
    }
    /**
     * 记下本节点正在为这些 Gene 提交发布。
     * 单独发布的 Gene 从来不需要 binding，也就不会在 ledger 里登记任何 parent 事实；
     * 没有这条事实，之后单独发布引用它的 Capsule 必然被 publish_binding_missing 拒绝。
     */
    recordPublishingParents(assets) {
        try {
            for (const asset of assets)
                this.publishBindingLedger.recordPublishingParent(asset);
        }
        catch { /* best-effort: 本机记账失败不得让发布失败 */ }
    }
    /**
     * parent 发布终态失败：这份 parent 不再授权单独发布的 Capsule。
     * 可重试的失败不算终态，发布仍会继续。
     */
    recordFailedParents(envelope) {
        try {
            if (envelope.type !== 'asset_submit')
                return;
            for (const asset of this.submitEnvelopeAssets(envelope))
                this.publishBindingLedger.recordFailedParent(asset);
        }
        catch { /* best-effort: 本机记账失败不得让发布失败 */ }
    }
    submitEnvelopeAssets(envelope) {
        if (envelope.type !== 'asset_submit')
            return [];
        return hubNs.splitAssetSubmitPayload(envelope.payload).assets;
    }
    currentHubMode() {
        return this.deps.hubMode ?? 'public';
    }
    handleHubModeBoundOutbound(envelope) {
        if (envelope.type !== 'asset_submit')
            return this.handleSynchronousProxyOutbound(envelope);
        const payload = asRecord(envelope.payload);
        const rawQueuedMode = payload[OUTBOUND_HUB_MODE_FIELD];
        const queuedMode = rawQueuedMode === undefined ? 'public' : String(rawQueuedMode);
        const currentMode = this.currentHubMode();
        if ((queuedMode !== 'public' && queuedMode !== 'private') || queuedMode !== currentMode) {
            throw new OutboundHubModeMismatchError(queuedMode, currentMode);
        }
        const outboundPayload = { ...payload };
        delete outboundPayload[OUTBOUND_HUB_MODE_FIELD];
        return this.handleSynchronousProxyOutbound({ ...envelope, payload: outboundPayload });
    }
    async publishSynchronousBundle(envelope) {
        let cached = this.readSynchronousAssetSubmitOutcome(envelope);
        if (cached?.kind === 'failed'
            && cached.body['error'] === 'hub_credential_revoked_or_invalid'
            && !this.hubAuthFailed()) {
            this.store.deleteProcessed([
                synchronousAssetSubmitOutcomeKey(envelope.idempotencyKey),
                synchronousAssetSubmitAcceptanceKey(envelope.idempotencyKey),
            ]);
            if (this.store.getStatus(envelope.id)?.dlq) {
                this.store.replayDlq(envelope.id, this.now());
                this.notifyNewOutbound();
            }
            cached = undefined;
        }
        if (cached)
            return cached;
        const inflight = this.synchronousAssetSubmitInflight.get(envelope.idempotencyKey);
        if (inflight)
            return this.waitForSynchronousAssetSubmit(inflight, envelope.id);
        const { stored } = this.store.send(envelope);
        this.recordPublishingParents(this.submitEnvelopeAssets(envelope));
        const cachedAfterInsert = this.readSynchronousAssetSubmitOutcome(envelope);
        if (cachedAfterInsert)
            return cachedAfterInsert;
        if (!stored) {
            const existingInflight = this.synchronousAssetSubmitInflight.get(envelope.idempotencyKey);
            return existingInflight
                ? this.waitForSynchronousAssetSubmit(existingInflight, envelope.id)
                : { kind: 'pending', messageId: envelope.id };
        }
        this.store.defer(envelope.id, 'synchronous asset submit attempt in progress', this.now(), SYNC_ASSET_SUBMIT_DIRECT_RETRY_GRACE_MS);
        this.notifyNewOutbound();
        const request = this.executeSynchronousAssetSubmit(envelope);
        this.synchronousAssetSubmitInflight.set(envelope.idempotencyKey, request);
        void request.finally(() => {
            if (this.synchronousAssetSubmitInflight.get(envelope.idempotencyKey) === request) {
                this.synchronousAssetSubmitInflight.delete(envelope.idempotencyKey);
            }
        }).catch(() => { });
        return this.waitForSynchronousAssetSubmit(request, envelope.id);
    }
    waitForSynchronousAssetSubmit(request, messageId) {
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                resolve({ kind: 'pending', messageId });
            }, this.assetSubmitResponseTimeoutMs);
            timeout.unref?.();
            void request.then((outcome) => {
                clearTimeout(timeout);
                resolve(outcome);
            }, (error) => {
                clearTimeout(timeout);
                reject(error);
            });
        });
    }
    async executeSynchronousAssetSubmit(envelope) {
        try {
            const receipt = await this.proxyHandler(envelope);
            const firstObservation = this.cacheSynchronousAssetSubmitSuccess(envelope, receipt);
            if (firstObservation) {
                try {
                    this.publishRecallVerifier.observeAcceptedPublish(envelope, receipt);
                }
                catch { /* best-effort */ }
                this.composeRecipeAfterAcceptedSubmit(envelope);
            }
            if (this.store.getById(envelope.id)?.status !== 'in_flight')
                this.store.complete(envelope.id, this.now());
            return { kind: 'accepted', receipt };
        }
        catch (error) {
            if (isAuthLikeError(error))
                this.markHubAuthFailed(error);
            const current = this.store.getById(envelope.id);
            const currentStatus = this.store.getStatus(envelope.id);
            const cached = this.readSynchronousAssetSubmitOutcome(envelope);
            // Once acceptance is durable, later publish or local-finalization errors cannot turn the external outcome
            // into a failure. A late acceptance may also need to recover an intent that a racing rejection put in DLQ.
            if (cached?.kind === 'accepted') {
                if (currentStatus?.dlq) {
                    try {
                        this.store.replayDlq(envelope.id, this.now());
                        this.notifyNewOutbound();
                    }
                    catch (recoveryError) {
                        this.recordTickError('outbound', recoveryError);
                    }
                }
                return cached;
            }
            const failure = mapSynchronousPublishFailure(error);
            const outcome = { kind: 'failed', ...failure, error };
            if (this.shadowMode)
                return outcome;
            if (isTerminalSynchronousPublishFailure(error))
                this.recordFailedParents(envelope);
            if (current?.status !== 'in_flight') {
                const message = safeDaemonMessage(JSON.stringify(failure.body), MAX_PROXY_TICK_ERROR_LENGTH);
                const outcomeKey = synchronousAssetSubmitOutcomeKey(envelope.idempotencyKey);
                const acceptedKey = synchronousAssetSubmitAcceptanceKey(envelope.idempotencyKey);
                const transitionNow = this.now();
                const terminal = isTerminalSynchronousPublishFailure(error);
                const transitioned = terminal
                    ? this.store.failAndMarkProcessedUnlessProcessed(envelope.id, [acceptedKey], outcomeKey, { kind: 'failed', ...failure }, message, transitionNow, 1)
                    : isRetryableSynchronousPublishFailure(error)
                        ? this.store.deferUnlessProcessed(envelope.id, acceptedKey, message, transitionNow, synchronousPublishRetryAfterMs(error, failure))
                        : this.store.failUnlessProcessed(envelope.id, acceptedKey, message, transitionNow);
                if (!transitioned) {
                    const persisted = this.readSynchronousAssetSubmitOutcome(envelope);
                    if (persisted)
                        return persisted;
                }
                if (terminal) {
                    const persisted = this.readSynchronousAssetSubmitOutcome(envelope);
                    if (persisted?.kind === 'accepted')
                        return persisted;
                }
                this.notifyNewOutbound();
            }
            if (error instanceof hubNs.PublishRejectedError && error.status === 'project_scope_unavailable') {
                return { kind: 'pending', messageId: envelope.id };
            }
            return outcome;
        }
    }
    async handleSynchronousProxyOutbound(envelope) {
        if (!isSynchronousAssetSubmitEnvelope(envelope))
            return this.proxyHandler(envelope);
        const cached = this.readSynchronousAssetSubmitOutcome(envelope);
        if (cached?.kind === 'accepted')
            return cached.receipt;
        if (cached?.kind === 'failed')
            throw cachedSynchronousAssetSubmitFailure(cached);
        const inflight = this.synchronousAssetSubmitInflight.get(envelope.idempotencyKey);
        if (inflight) {
            const outcome = await this.waitForSynchronousAssetSubmit(inflight, envelope.id);
            if (outcome.kind === 'accepted')
                return outcome.receipt;
            if (outcome.kind === 'failed')
                throw outcome.error ?? cachedSynchronousAssetSubmitFailure(outcome);
            if (this.synchronousAssetSubmitInflight.get(envelope.idempotencyKey) === inflight) {
                this.synchronousAssetSubmitInflight.delete(envelope.idempotencyKey);
            }
            throw new HubUnreachableError('synchronous asset submit is still pending');
        }
        try {
            const receipt = await this.proxyHandler(envelope);
            const firstObservation = this.cacheSynchronousAssetSubmitSuccess(envelope, receipt);
            if (firstObservation) {
                try {
                    this.publishRecallVerifier.observeAcceptedPublish(envelope, receipt);
                }
                catch { /* best-effort */ }
                this.composeRecipeAfterAcceptedSubmit(envelope);
            }
            return receipt;
        }
        catch (error) {
            const cached = this.readSynchronousAssetSubmitOutcome(envelope);
            if (cached?.kind === 'accepted')
                return cached.receipt;
            if (isTerminalSynchronousPublishFailure(error))
                this.cacheSynchronousAssetSubmitTerminal(envelope, error);
            throw error;
        }
    }
    readSynchronousAssetSubmitOutcome(envelope) {
        if (this.shadowMode || !isSynchronousAssetSubmitEnvelope(envelope))
            return undefined;
        const outcomeKey = synchronousAssetSubmitOutcomeKey(envelope.idempotencyKey);
        const value = asRecord(this.store.getProcessed(outcomeKey));
        if (value['kind'] === 'accepted' && Object.prototype.hasOwnProperty.call(value, 'receipt')) {
            const receipt = asRecord(value['receipt']);
            if (receipt['bundleId'] === 'shadow-bundle'
                && typeof receipt['receiptId'] === 'string'
                && receipt['receiptId'].startsWith('shadow-')) {
                this.store.deleteProcessed([
                    outcomeKey,
                    synchronousAssetSubmitAcceptanceKey(envelope.idempotencyKey),
                ]);
                return undefined;
            }
            const backfilled = this.store.markProcessedIf(outcomeKey, synchronousAssetSubmitAcceptanceKey(envelope.idempotencyKey), { accepted: true }, this.now(), (current) => {
                const record = asRecord(current);
                return record['kind'] === 'accepted' && Object.prototype.hasOwnProperty.call(record, 'receipt');
            });
            if (!backfilled)
                return this.readSynchronousAssetSubmitOutcome(envelope);
            return { kind: 'accepted', receipt: value['receipt'] };
        }
        if (value['kind'] === 'failed') {
            const statusCode = positiveFiniteNumber(value['statusCode']);
            if (statusCode !== undefined && isRecordValue(value['body'])) {
                // Scope failures can be retried after an operator repairs the local index and replays
                // the DLQ entry. A Hub rejection or a confirmed acceptance remains authoritative.
                if (value['body']['error'] === 'project_scope_unavailable' && !this.store.getStatus(envelope.id)?.dlq)
                    return undefined;
                return { kind: 'failed', statusCode, body: value['body'] };
            }
        }
        return undefined;
    }
    cacheSynchronousAssetSubmitSuccess(envelope, receipt) {
        if (this.shadowMode || !isSynchronousAssetSubmitEnvelope(envelope))
            return undefined;
        const key = synchronousAssetSubmitOutcomeKey(envelope.idempotencyKey);
        const acceptedKey = synchronousAssetSubmitAcceptanceKey(envelope.idempotencyKey);
        const cached = this.readSynchronousAssetSubmitOutcome(envelope);
        if (cached?.kind === 'accepted')
            return false;
        // Acceptance is monotonic: a concurrent attempt may reject after another request reached the Hub, but a
        // real acceptance must supersede an earlier rejection so replay reflects the economic side effect.
        this.store.replaceProcessedWithMarker(key, { kind: 'accepted', receipt }, acceptedKey, { accepted: true }, this.now());
        return true;
    }
    cacheSynchronousAssetSubmitTerminal(envelope, error) {
        if (this.shadowMode || !isSynchronousAssetSubmitEnvelope(envelope))
            return;
        if (this.store.isProcessed(synchronousAssetSubmitAcceptanceKey(envelope.idempotencyKey)))
            return;
        if (this.readSynchronousAssetSubmitOutcome(envelope)?.kind === 'accepted')
            return;
        const failure = mapSynchronousPublishFailure(error);
        this.store.markProcessed(synchronousAssetSubmitOutcomeKey(envelope.idempotencyKey), {
            kind: 'failed',
            ...failure,
        }, this.now());
    }
    writeSynchronousAssetSubmitOutcome(ctx, outcome, extra = {}) {
        if (outcome.kind === 'accepted') {
            ctx.json(200, { ...withSynchronousPublishStatus(outcome.receipt, 'accepted'), ...extra });
        }
        else if (outcome.kind === 'failed') {
            ctx.json(outcome.statusCode, { ...withSynchronousPublishStatus(outcome.body, 'failed'), ...extra });
        }
        else {
            ctx.json(202, {
                status: 'pending',
                message_id: outcome.messageId,
                durable: true,
                publish_status: 'pending',
                queued: true,
                ...extra,
            });
        }
    }
    async handleAtpRoute(ctx) {
        if (!ctx.url.pathname.startsWith('/atp/'))
            return false;
        if (!this.atp) {
            ctx.json(503, { ok: false, error: 'atp_not_configured' });
            return true;
        }
        const body = ctx.req.method === 'GET' ? {} : asRecord(await ctx.readJson());
        if (ctx.route === 'POST /atp/order') {
            const consent = this.deps.atpOrderConsent;
            if (!consent) {
                ctx.json(403, { ok: false, status: 403, error: 'atp_spend_consent_required', message: 'ATP order refused: spend consent gate is not configured' });
                return true;
            }
            try {
                consent.assertAllowed();
            }
            catch (err) {
                ctx.json(403, {
                    ok: false,
                    status: 403,
                    error: 'atp_spend_consent_required',
                    message: err instanceof Error ? err.message : 'ATP order refused: auto-spend consent is disabled',
                });
                return true;
            }
            const capabilities = Array.isArray(body['capabilities']) ? body['capabilities'].filter((s) => typeof s === 'string') : [];
            this.writeAtpJson(ctx, await this.atp.placeOrder({
                capabilities,
                budget: numberBody(body, 'budget'),
                routingMode: stringBody(body, 'routingMode') ?? stringBody(body, 'routing_mode'),
                verifyMode: stringBody(body, 'verifyMode') ?? stringBody(body, 'verify_mode'),
                question: stringBody(body, 'question'),
                signals: Array.isArray(body['signals']) ? body['signals'].filter((s) => typeof s === 'string') : undefined,
                minReputation: numberBody(body, 'minReputation') ?? numberBody(body, 'min_reputation'),
            }));
            return true;
        }
        if (ctx.route === 'POST /atp/deliver') {
            const orderId = stringBody(body, 'orderId') ?? stringBody(body, 'order_id') ?? '';
            this.writeAtpJson(ctx, await this.atp.submitDelivery(orderId, body['proofPayload'] ?? body['proof_payload'] ?? {}));
            return true;
        }
        if (ctx.route === 'POST /atp/verify') {
            const orderId = stringBody(body, 'orderId') ?? stringBody(body, 'order_id') ?? '';
            this.writeAtpJson(ctx, await this.atp.verifyDelivery(orderId, stringBody(body, 'action') ?? 'confirm'));
            return true;
        }
        if (ctx.route === 'POST /atp/settle') {
            const orderId = stringBody(body, 'orderId') ?? stringBody(body, 'order_id') ?? '';
            this.writeAtpJson(ctx, await this.atp.settleOrder(orderId));
            return true;
        }
        if (ctx.route === 'POST /atp/dispute') {
            const orderId = stringBody(body, 'orderId') ?? stringBody(body, 'order_id') ?? '';
            this.writeAtpJson(ctx, await this.atp.disputeOrder(orderId, stringBody(body, 'reason') ?? ''));
            return true;
        }
        if (ctx.route === 'GET /atp/merchant/tier') {
            this.writeAtpJson(ctx, await this.atp.getMerchantTier(ctx.url.searchParams.get('node_id') ?? undefined));
            return true;
        }
        if (ctx.req.method === 'GET' && ctx.url.pathname.startsWith('/atp/order/')) {
            const orderId = decodeURIComponent(ctx.url.pathname.slice('/atp/order/'.length));
            this.writeAtpJson(ctx, await this.atp.getOrderStatus(orderId));
            return true;
        }
        if (ctx.route === 'GET /atp/proofs') {
            this.writeAtpJson(ctx, await this.atp.listProofs({
                nodeId: this.lifecycle.nodeId,
                role: ctx.url.searchParams.get('role') ?? undefined,
                status: ctx.url.searchParams.get('status') ?? undefined,
                limit: numberQuery(ctx.url, 'limit'),
            }));
            return true;
        }
        if (ctx.route === 'GET /atp/policy') {
            this.writeAtpJson(ctx, await this.atp.getAtpPolicy());
            return true;
        }
        ctx.json(404, { ok: false, error: 'unknown_atp_route' });
        return true;
    }
    writeAtpJson(ctx, body) {
        const rec = asRecord(body);
        const status = rec['ok'] === false && typeof rec['status'] === 'number' ? rec['status'] : 200;
        ctx.json(status, body);
    }
}
function withinRecallLimit(assets, limit, withheld) {
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1)
        return [...assets];
    const cap = Math.floor(limit);
    if (withheld.size === 0)
        return assets.slice(0, cap);
    let slots = cap;
    return assets.filter((asset, index) => {
        // Keep denial receipts for the original window without charging them to the result budget.
        if (withheld.has(asset))
            return index < cap;
        if (slots === 0)
            return false;
        slots -= 1;
        return true;
    });
}
function localRecallReport(local) {
    if (!local || (local.diagnostics.considered === 0 && !local.diagnostics.error))
        return {};
    return { local_recall: local.diagnostics };
}
function isAssetByIdFetcher(value) {
    return Boolean(value && typeof value === 'object' && typeof value.fetchAssetById === 'function');
}
function isTrialControlReporter(value) {
    return Boolean(value && typeof value === 'object' && typeof value.recordTrialControl === 'function');
}
/** Treat a dynamically loaded adapter like the IPC peer. Only a recorded report can carry aggregate statistics. */
function proxyReuseReceipt(value) {
    const receipt = hubNs.normalizeReuseResultReceipt(value, isTerminalHubRejectionStatus);
    if (!receipt.recorded)
        return receipt;
    const envelope = asRecord(value);
    const source = envelope['payload'] === undefined ? envelope : asRecord(envelope['payload']);
    const { total, success, successRate } = asRecord(source['reuseStats']);
    const isCount = (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
    if (isCount(total) && isCount(success) && success <= total
        && typeof successRate === 'number' && Number.isFinite(successRate) && successRate >= 0 && successRate <= 1) {
        return { ...receipt, reuseStats: { total, success, successRate } };
    }
    return receipt;
}
function isReuseResultReporter(value) {
    return Boolean(value && typeof value === 'object' && typeof value.recordReuseResult === 'function');
}
function isReviewSubmitter(value) {
    return Boolean(value && typeof value === 'object' && typeof value.submitAssetReview === 'function');
}
function initReviewSubsystem(rawHub, hubToUse, assetStore, assetStoreDir, shadow, now) {
    const reviewSubmitter = !shadow && isReviewSubmitter(hubToUse)
        ? hubToUse
        : (!shadow && isReviewSubmitter(rawHub) ? rawHub : undefined);
    const reviewHistoryBase = assetStoreDir ?? (assetStore instanceof assetstore.LocalJsonlProvider ? assetStore.baseDir : undefined);
    const reviewHistory = reviewHistoryBase
        ? new hubNs.FileReviewHistory(join(reviewHistoryBase, 'hub-review-history.json'), {
            ttlMs: hubNs.DEFAULT_REVIEW_COOLDOWN_MS,
            now,
        })
        : undefined;
    return { reviewSubmitter, reviewHistory };
}
const REVIEW_UNAVAILABLE_FETCH = { degraded: true, review_status: 'unavailable' };
function benchmarkReviewWithholding(asset, reviewed, provenance, otherwiseAllowed, reuseWithheld) {
    if (provenance?.trusted === false)
        return 'trust_rejected';
    const review = reviewed?.get(asset.asset_id);
    if ((review && review.state !== 'approved') || (reviewed && asset.type === 'AntiGene' && !review))
        return 'review_rejected';
    if (otherwiseAllowed && !reviewed)
        return 'review_unavailable';
    return reuseWithheld ? 'review_rejected' : undefined;
}
const REVIEWABLE_TIERS = new Set(['L1', 'L2', 'L3']);
const MAX_REVIEW_DELIVERY_IDENTITIES = 500;
function isWithheldReview(record) {
    return record?.state === 'rejected' || record?.state === 'quarantined';
}
function isAssetReuseQuarantined(assetId, snapshot, realtime, audit) {
    const rec = snapshot?.get(assetId);
    const auditAttempt = audit.get(assetId);
    if (auditAttempt && !reuseAttemptSuperseded(auditAttempt, rec))
        return true;
    const realtimeAttempt = realtime.get(assetId);
    if (realtimeAttempt && !reuseAttemptSuperseded(realtimeAttempt, rec))
        return true;
    return isWithheldReview(rec);
}
function reuseAttemptSuperseded(attempt, current) {
    if (current?.state !== 'approved')
        return false;
    const previous = attempt.previous;
    if (attempt.source === 'audit') {
        return current.by !== 'auto-promote' && current.by !== 'proxy-auto-promote' && !isDeepStrictEqual(current, previous);
    }
    return !previous || current.at !== previous.at || current.by !== previous.by || current.reason !== previous.reason;
}
function tryQuarantineInLedger(review, assetId, pending, commit) {
    try {
        return review.quarantineReuseIfCurrent(assetId, pending.previous, pending.reason, commit);
    }
    catch {
        // The receipt remains valid. The caller keeps the failed quarantine pending for recall admission.
        return undefined;
    }
}
function readExistingRecordSafe(review, assetId) {
    try {
        return review.get(assetId);
    }
    catch {
        return undefined;
    }
}
function initialCounterFromApproval(existing) {
    if (!existing || existing.state !== 'approved') {
        return { failed: 0, stale: 0, unsafe: 0, baseFailed: 0, baseStale: 0, baseUnsafe: 0 };
    }
    const forgiven = algo.parseReusePruneCounts(assetstore.forgivenReusePruneReason(existing));
    if (!forgiven) {
        return { failed: 0, stale: 0, unsafe: 0, baselineAt: existing.at, baseFailed: 0, baseStale: 0, baseUnsafe: 0 };
    }
    return {
        failed: 0,
        stale: 0,
        unsafe: 0,
        baselineAt: existing.at,
        baseFailed: forgiven.negative,
        baseStale: forgiven.stale,
        baseUnsafe: forgiven.unsafe,
    };
}
function baseCounterForRecord(prev, existing) {
    if (!prev)
        return initialCounterFromApproval(existing);
    if (existing && existing.state === 'approved' && prev.baselineAt !== existing.at) {
        return {
            failed: 0,
            stale: 0,
            unsafe: 0,
            baselineAt: existing.at,
            baseFailed: prev.baseFailed + prev.failed,
            baseStale: prev.baseStale + prev.stale,
            baseUnsafe: prev.baseUnsafe + prev.unsafe,
        };
    }
    return prev;
}
function advanceCounter(prev, outcome) {
    return {
        ...prev,
        failed: prev.failed + 1,
        stale: outcome === 'stale' ? prev.stale + 1 : prev.stale,
        unsafe: outcome === 'unsafe' ? prev.unsafe + 1 : prev.unsafe,
    };
}
function reuseSuccessStateKey(assetId) {
    return `reuse-prune:success:${createHash('sha256').update(assetId).digest('hex')}`;
}
const REUSE_RETRY_CHECKPOINT = 'reuse-prune:retry:v1';
function bufferDeferredReuse(deferred, event) {
    const previous = deferred.get(event.key);
    if (!previous || (previous.outcome !== 'success' && event.outcome === 'success')) {
        deferred.set(event.key, { ...event, deferredAt: event.deferredAt ?? Date.now() });
    }
}
function isDeferredReuseEvent(event) {
    const row = asRecord(event);
    const approval = asRecord(row['receiptApproval']);
    return typeof row['assetId'] === 'string' && typeof row['key'] === 'string'
        && typeof row['outcome'] === 'string' && ['success', 'failed', 'mismatched', 'stale', 'unsafe'].includes(row['outcome'])
        && typeof row['deferredAt'] === 'number' && Number.isFinite(row['deferredAt'])
        && (row['receiptApproval'] === undefined || (approval['state'] === 'approved' && typeof approval['at'] === 'string'
            && approval['assetId'] === row['assetId']));
}
function isPendingReuseAttempt(entry) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string')
        return false;
    const attempt = asRecord(entry[1]);
    const previous = asRecord(attempt['previous']);
    return typeof attempt['reason'] === 'string' && attempt['reason'].startsWith('reuse-prune:')
        && (attempt['source'] === undefined || attempt['source'] === 'audit')
        && (attempt['revision'] === undefined || typeof attempt['revision'] === 'string')
        && (attempt['previous'] === null || (previous['assetId'] === entry[0] && typeof previous['at'] === 'string'
            && ['approved', 'quarantined', 'rejected'].some((state) => state === previous['state'])));
}
function parseReuseRetryCheckpoint(saved) {
    const { deferred, pending, auditUnobserved, auditRevisions } = asRecord(JSON.parse(saved));
    if (!Array.isArray(deferred) || !deferred.every(isDeferredReuseEvent) || !Array.isArray(pending) || !pending.every(isPendingReuseAttempt)) {
        throw new Error('invalid_reuse_quarantine_retry_checkpoint');
    }
    const seenAttempts = new Set();
    for (const [assetId, attempt] of pending) {
        const key = `${attempt.source ?? 'realtime'}:${assetId}`;
        if (seenAttempts.has(key))
            throw new Error('invalid_reuse_quarantine_retry_checkpoint');
        seenAttempts.add(key);
    }
    if (auditUnobserved === undefined)
        return { deferred, pending };
    if (!Array.isArray(auditUnobserved) || !auditUnobserved.every(id => typeof id === 'string' && id.length > 0)) {
        throw new Error('invalid_reuse_quarantine_retry_checkpoint');
    }
    if (auditRevisions === undefined)
        return { deferred, pending, auditUnobserved };
    if (!Array.isArray(auditRevisions) || !auditRevisions.every((entry) => Array.isArray(entry) && entry.length === 2
        && typeof entry[0] === 'string' && typeof entry[1] === 'string')) {
        throw new Error('invalid_reuse_quarantine_retry_checkpoint');
    }
    return { deferred, pending, auditUnobserved, auditRevisions };
}
function reuseQuarantineEvidence(report) {
    if (!REVIEWABLE_TIERS.has(report.evidence?.['tier']) || report.evidence?.['source'] === 'reported')
        return undefined;
    // Legacy reports without a stable identity may be accepted by the Hub more than once.
    const identity = report.taskId ?? report.idempotencyKey;
    if (!identity && report.outcome !== 'success')
        return undefined;
    const key = identity ? [report.taskId ? 'task' : 'request', identity] : ['success'];
    const eventKey = createHash('sha256').update(JSON.stringify([report.assetId, ...key])).digest('hex');
    return { assetId: report.assetId, outcome: report.outcome, key: eventKey };
}
function planRealtimeQuarantine(report, review, streaks, seenTasks) {
    if (seenTasks.has(report.key))
        return;
    const existing = readExistingRecordSafe(review, report.assetId);
    if (existing === undefined)
        return 'deferred';
    seenTasks.add(report.key);
    if (report.deferredAt !== undefined && existing?.state === 'approved' && Date.parse(existing.at) >= report.deferredAt
        && !isDeepStrictEqual(existing, report.receiptApproval))
        return;
    const next = advanceCounter(baseCounterForRecord(streaks.get(report.assetId), existing), report.outcome);
    streaks.set(report.assetId, next);
    if (!algo.quarantineMeetsMargin({ success: 0, negative: next.failed, stale: next.stale, unsafe: next.unsafe }))
        return;
    return {
        previous: existing,
        reason: `reuse-prune: 0 success / ${next.baseFailed + next.failed} negative (stale=${next.baseStale + next.stale}, unsafe=${next.baseUnsafe + next.unsafe})`,
        revision: randomUUID(),
    };
}
async function isReviewableReuseReport(report, provenance, store, deliveredFromHub) {
    if (!REVIEWABLE_TIERS.has(report.evidence?.['tier']) || report.evidence?.['source'] === 'reported')
        return false;
    try {
        const prov = provenance?.get(report.assetId);
        if (prov)
            return prov.source === 'hub';
        return deliveredFromHub && (!store || (await store.get(report.assetId)) === null);
    }
    catch {
        return false;
    }
}
function buildReuseReviewParams(report) {
    const check = asRecord(report.evidence?.['check']);
    const score = report.outcome === 'success' ? (check['fail_then_pass'] === true ? 0.78 : 0.92) : 0.2;
    const staleMatch = typeof report.reason === 'string' ? /\(stale:\s*([a-z0-9_]+)\)/i.exec(report.reason) : null;
    return {
        reusedAssetId: report.assetId,
        sourceType: 'reuse_result',
        outcome: {
            status: report.outcome,
            score,
            ...(staleMatch?.[1] ? { staleSignal: staleMatch[1] } : {}),
            ...(report.reason ? { reason: report.reason } : {}),
        },
        environment: {
            os: process.platform,
            runtime: `node-${process.versions.node}`,
        },
        runId: report.taskId ?? null,
    };
}
function isPrivateBoundReuseFeedback(value) {
    return Boolean(value && typeof value === 'object'
        && typeof value.feedbackDestinationId === 'function'
        && typeof value.recordReuseResultBound === 'function');
}
function privateFeedbackDestinationId(adapterDestination, nodeId, namespace) {
    if (typeof adapterDestination !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(adapterDestination)
        || typeof nodeId !== 'string' || !nodeId.trim())
        return undefined;
    return `sha256:${createHash('sha256').update(JSON.stringify([
        'private', adapterDestination, nodeId, namespace,
    ])).digest('hex')}`;
}
function validatorUnavailableReceipt(nonce) {
    const supported = typeof nonce === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(nonce);
    return { valid: false, reason: 'validate_not_configured', ...(supported ? { validator_nonce: nonce } : {}) };
}
function configuredValidationReceipt(receipt) {
    const body = asRecord(receipt);
    const reason = body['reason'] ?? asRecord(body['payload'])['reason'];
    // Keep the absence marker reserved for the Proxy, including for legacy clients.
    return reason === 'validate_not_configured' ? { valid: false, reason: 'validation_failed' } : receipt;
}
function isValidator(value) {
    return Boolean(value && typeof value === 'object' && typeof value.validate === 'function');
}
function assetMatchesId(asset, assetId) {
    if (!reference.isExecutionEligible(asset) || !reference.isExecutionEligible(assetId))
        return false;
    if (!asset)
        return false;
    return assetId.startsWith('sha256:')
        ? asset.asset_id === assetId
        : asset.asset_id === assetId || asset['id'] === assetId;
}
function hubModeMismatch(expected, actual) {
    return expected !== undefined && expected !== (actual ?? 'public');
}
function singleHeader(value) {
    return Array.isArray(value) ? value[0] : value;
}
function uniqueStrings(values) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
        if (typeof value !== 'string' || value.length === 0 || seen.has(value))
            continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}
function assetSearchCacheKey(runtimeNamespace, query, limit) {
    return JSON.stringify({
        runtimeNamespace: runtimeNamespace ?? 'default',
        kind: query.kind ?? null,
        signalsAny: uniqueStrings(query.signalsAny ?? []).sort(),
        category: query.category ?? null,
        gene: query.gene ?? null,
        text: query.text ?? null,
        limit,
    });
}
function assetSearchRetryAfterMs(error, fallbackMs) {
    const structured = asRecord(error);
    const details = asRecord(structured['details']);
    const structuredStatus = structured['statusCode']
        ?? structured['status']
        ?? details['statusCode']
        ?? details['status'];
    const status = error instanceof HubClientError
        ? error.status
        : (typeof structuredStatus === 'number'
            ? structuredStatus
            : (typeof structuredStatus === 'string' ? Number(structuredStatus) : NaN));
    if (status !== 429)
        return undefined;
    const body = asRecord(error instanceof HubClientError ? error.body : structured['body']);
    const retryAfterMs = positiveFiniteNumber(error instanceof HubClientError
        ? error.retryAfterMs
        : structured['retryAfterMs'] ?? details['retryAfterMs']) ?? positiveFiniteNumber(body['retry_after_ms'] ?? body['retryAfterMs']);
    const retryAfterSeconds = positiveFiniteNumber(body['retry_after'] ?? body['retryAfter']);
    return Math.floor(Math.min(retryAfterMs ?? (retryAfterSeconds !== undefined ? retryAfterSeconds * 1_000 : fallbackMs), MAX_TIMER_DELAY_MS));
}
function positiveFiniteNumber(value) {
    const parsed = typeof value === 'number'
        ? value
        : (typeof value === 'string' && value.trim().length > 0 ? Number(value) : NaN);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
function positiveIntegerOr(value, fallback) {
    const parsed = positiveFiniteNumber(value);
    return parsed === undefined ? fallback : Math.max(1, Math.floor(parsed));
}
function boundedRequestLimit(value, fallback, maximum) {
    if (value === undefined)
        return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
        return undefined;
    return Math.min(value, maximum);
}
const RECALL_TIMEOUT_MIN_MS = 100;
const RECALL_TIMEOUT_MAX_MS = 30_000;
/** A recall's `timeout_ms` bounds each Hub request it makes; without it the Hub transport keeps its own default. */
function recallHubOptions(timeoutMs) {
    if (timeoutMs === undefined)
        return undefined;
    const valid = typeof timeoutMs === 'number' && Number.isSafeInteger(timeoutMs)
        && timeoutMs >= RECALL_TIMEOUT_MIN_MS && timeoutMs <= RECALL_TIMEOUT_MAX_MS;
    return valid ? { timeoutMs } : null;
}
function legacyMailboxRuntimeNamespace(requestedChannel, runtimeNamespace) {
    if (requestedChannel === undefined || requestedChannel === 'evomap-hub' || requestedChannel === runtimeNamespace) {
        return runtimeNamespace;
    }
    return undefined;
}
function mailboxDirection(value) {
    return value === 'inbound' || value === 'outbound' || value === 'local' ? value : undefined;
}
function assetKind(value) {
    return value === 'Gene' || value === 'Capsule' || value === 'EvolutionEvent' || value === 'AntiGene' ? value : undefined;
}
function nonEmptyTrimmed(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function nonNegativeNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function recipeComposeMetadataFromBody(body) {
    const dnaSteps = [body['dna_steps'], body['verified_genes'], body['gene_sequence']].find(Array.isArray);
    const reusedAssetIds = Array.isArray(body['reused_asset_ids']) ? body['reused_asset_ids'] : undefined;
    const title = nonEmptyTrimmed(body['title']);
    const description = nonEmptyTrimmed(body['description']);
    const pricePerExecution = nonNegativeNumber(body['pricePerExecution']) ?? nonNegativeNumber(body['price_per_execution']);
    return {
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(dnaSteps ? { dna_steps: dnaSteps } : {}),
        ...(reusedAssetIds ? { reused_asset_ids: reusedAssetIds } : {}),
        ...(pricePerExecution !== undefined ? { pricePerExecution } : {}),
    };
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function normalizeAssetSubmitBundle(body) {
    if (Object.prototype.hasOwnProperty.call(body, 'assets')) {
        const assets = body['assets'];
        return Array.isArray(assets) && assets.length > 0 && assets.every(isNonEmptyAssetRecord)
            ? assets
            : null;
    }
    return isNonEmptyAssetRecord(body['asset']) ? [body['asset']] : null;
}
function isNonEmptyAssetRecord(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0);
}
function classifySynchronousAssetSubmit(items) {
    const wireLooking = items.map(isWireLookingAsset);
    const legacyLoose = items.map(isClearlyLegacyLooseAsset);
    if (wireLooking.every(Boolean)) {
        const bundle = [];
        for (let index = 0; index < items.length; index += 1) {
            const item = items[index];
            // 保持既有人工 wire 的结构分类合同；完整 schema/执行授权属于各自明确的准入门。
            // Gene 本地 hints 只从检查副本剥离，不改变 ledger 绑定的实际记录。
            if (!wire.validateWire(item['type'] === 'Gene' ? wire.stripGeneHints(item) : item).ok) {
                return { ok: false, error: `asset ${index}: malformed V2 wire asset` };
            }
            try {
                const normalized = assetstore.normalizeForPut(item);
                if (!normalized.verified) {
                    return { ok: false, error: `asset ${index}: a verified content-addressed asset_id is required` };
                }
                bundle.push(normalized.record);
            }
            catch {
                return { ok: false, error: `asset ${index}: asset_id does not match its content` };
            }
        }
        return { ok: true, kind: 'wire', bundle };
    }
    if (legacyLoose.every(Boolean))
        return { ok: true, kind: 'legacy', items };
    if (wireLooking.some(Boolean) && legacyLoose.some(Boolean)) {
        return { ok: false, error: 'wire assets and legacy loose assets cannot be mixed in one request' };
    }
    if (wireLooking.some(Boolean)) {
        return { ok: false, error: 'all wire-looking items must be valid content-addressed V2 assets' };
    }
    return { ok: false, error: 'unsupported asset input; provide V2 wire assets or legacy content/summary/strategy' };
}
function isWireLookingAsset(value) {
    return Object.prototype.hasOwnProperty.call(value, 'schema_version')
        || Object.prototype.hasOwnProperty.call(value, 'asset_id');
}
function isClearlyLegacyLooseAsset(value) {
    if (Object.prototype.hasOwnProperty.call(value, 'schema_version')
        || Object.prototype.hasOwnProperty.call(value, 'asset_id'))
        return false;
    return ['content', 'summary', 'strategy'].some((key) => Object.prototype.hasOwnProperty.call(value, key));
}
const verifiedOnly = (outcome) => (isVerificationFailure(outcome) ? undefined : outcome);
function traceFailure(trace, expectedValidation) {
    const failedRow = trace.find((row) => row && Number.isInteger(row.exit) && row.exit !== 0);
    if (failedRow)
        return verificationFailure('check_failed', { check: failedRow.command, exit: failedRow.exit, output: failedRow.summary ?? '' });
    const malformed = trace.some((row) => !row || typeof row.command !== 'string' || row.command.trim().length === 0 || !Number.isInteger(row.exit));
    return malformed || trace.length !== expectedValidation.length || trace.some((row, index) => row.command.trim() !== expectedValidation[index])
        ? verificationFailure('evidence_mismatch') : undefined;
}
async function verificationOutcome(verifier, input, expectedValidation, timeoutMs = DEFAULT_PUBLISH_EXECUTION_VERIFY_TIMEOUT_MS, parentSignals = []) {
    if (!verifier)
        return verificationFailure('verifier_refused');
    if (parentSignals.some((signal) => signal.aborted))
        return verificationFailure('aborted');
    const boundedTimeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_PUBLISH_EXECUTION_VERIFY_TIMEOUT_MS;
    const controller = new AbortController();
    let timer;
    let resolveAborted;
    const aborted = new Promise((resolve) => {
        resolveAborted = () => resolve(verificationFailure('aborted'));
    });
    const onParentAbort = () => {
        if (!controller.signal.aborted)
            controller.abort(new Error('publish_verification_aborted'));
        resolveAborted();
    };
    for (const signal of parentSignals)
        signal.addEventListener('abort', onParentAbort, { once: true });
    try {
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => {
                if (!controller.signal.aborted)
                    controller.abort(new Error('publish_verification_timeout'));
                resolve(verificationFailure('timeout', { output: `no result within ${boundedTimeout} ms` }));
            }, boundedTimeout);
            timer.unref?.();
        });
        const candidate = await Promise.race([verifier(input, controller.signal), timeout, aborted]);
        if (!candidate)
            return verificationFailure('verifier_refused');
        if (isVerificationFailure(candidate))
            return candidate;
        if (controller.signal.aborted)
            return verificationFailure('aborted');
        if (!Array.isArray(candidate.trace) || candidate.trace.length === 0)
            return verificationFailure('evidence_mismatch');
        const failure = traceFailure(candidate.trace, expectedValidation);
        if (failure)
            return failure;
        if (!hubNs.isPublishVerificationRequest(input['verification_request'])
            || !hubNs.isPublishVerificationEvidence(candidate.binding)
            || wire.canonicalize(candidate.binding.request) !== wire.canonicalize(input['verification_request']))
            return verificationFailure('evidence_mismatch');
        // Compare the authoritative raw receipt first, then cross the common execution-evidence outlet exactly once.
        // A command that required redaction no longer identifies the executed program and must not unlock publication.
        const sanitized = verify.sanitizeExecutionPayload({
            trace: candidate.trace, validation: expectedValidation,
            ...(candidate.blast_radius ? { blast_radius: candidate.blast_radius } : {}),
        });
        return sanitized.blocked ? verificationFailure('evidence_mismatch') : { ...sanitized.value, binding: structuredClone(candidate.binding) };
    }
    catch (error) {
        return verificationFailure('verifier_error', { output: safeDaemonErrorMessage(error, MAX_PROXY_TICK_ERROR_LENGTH) });
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
        for (const signal of parentSignals)
            signal.removeEventListener('abort', onParentAbort);
        if (!controller.signal.aborted)
            controller.abort(new Error('publish_verification_complete'));
    }
}
function declaredValidationCommands(input) {
    const raw = input.validation ?? input.verification ?? (input.execution && typeof input.execution === 'object' && !Array.isArray(input.execution)
        ? input.execution['validation']
        : undefined);
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8)
        return undefined;
    const commands = raw.map((command) => typeof command === 'string' ? command.trim() : '');
    if (commands.some((command) => command.length === 0
        || command.length > 180
        || !verify.isValidationCommandAllowed(command)
        || verify.sanitizeExecutionCommand(command).blocked)) {
        return undefined;
    }
    return commands;
}
async function verificationAfterPreflight(verifier, input, timeoutMs, parentSignals = [], runtimeDomain = 'standalone', genePolicy, validationPlanDigest) {
    if (!verifier)
        return verificationFailure('verifier_refused');
    if (parentSignals.some((signal) => signal.aborted))
        return verificationFailure('aborted');
    const preflight = await hubNs.distillConversation(input, { persist: false, ...(genePolicy ? { genePolicy } : {}) });
    if (parentSignals.some((signal) => signal.aborted))
        return verificationFailure('aborted');
    if (!preflight.ok || !preflight.quality.ok || hubNs.isProjectBoundGene(preflight.gene)) {
        return verificationFailure('verifier_refused', { output: preflight.ok ? (preflight.quality.reason ?? 'project_bound_gene') : preflight.reason ?? '' });
    }
    const validation = declaredValidationCommands(input);
    if (!validation)
        return verificationFailure('verifier_refused', { output: 'validation_commands_not_allowed' });
    // 只把通过质量与命令策略预检的最小验证输入交给宿主，绝不转发调用方的 execution/status/trace。
    const verificationRequest = Object.freeze(hubNs.createConversationVerificationRequest(input, validation, runtimeDomain, randomUUID(), genePolicy, validationPlanDigest));
    return verificationOutcome(verifier, { validation, verification_request: verificationRequest }, validation, timeoutMs, parentSignals);
}
async function convertLegacyLooseAsset(value, verifyExecution, verifyExecutionTimeoutMs, ledger, sanitizeEnv = process.env, ...parentSignals) {
    const normalized = legacyLooseDistillInput(value);
    if (!normalized.ok)
        return normalized;
    const genePolicy = {
        ...(normalized.constraints ? { constraints: normalized.constraints } : {}),
        ...(normalized.category ? { category: normalized.category } : {}),
    };
    try {
        const verifiedExecution = verifiedOnly(await verificationAfterPreflight(verifyExecution, normalized.input, verifyExecutionTimeoutMs, parentSignals.filter((signal) => signal !== undefined), ledger?.runtimeDomain, genePolicy));
        const requestClient = hubNs.currentRequestClient();
        const distilled = await hubNs.distillConversation(normalized.input, {
            persist: false,
            ...(requestClient ? { client: requestClient } : {}),
            publishSanitizeEnv: sanitizeEnv,
            genePolicy,
            ...(verifiedExecution ? { verifiedExecution } : {}),
        });
        if (!distilled.ok)
            return { ok: false, error: `legacy_distill_${safeIdentifier(distilled.reason)}` };
        // Mirror the /conversation/distill route: a draft that passed the quality gate but was
        // blocked only by the missing host execution evidence must not be reported as a
        // quality-gate failure.
        if (distilled.publishable !== true) {
            return {
                ok: false,
                error: distilled.quality.ok && verifiedExecution === undefined
                    ? 'legacy_distill_execution_evidence'
                    : 'legacy_distill_quality_gate',
            };
        }
        if (!distilled.event)
            return { ok: false, error: 'legacy_distill_binding_missing' };
        const originalBundle = [distilled.gene, distilled.capsule, distilled.event];
        const deterministicBundle = hubNs.rebindSanitizedEvolutionEventBundle(originalBundle, originalBundle.map(deterministicDistilledAsset));
        const sanitized = hubNs.sanitizeBundle(deterministicBundle, { env: sanitizeEnv });
        if (sanitized.blocked)
            return { ok: false, error: 'legacy_distill_leak_blocked' };
        const bundle = sanitized.bundle;
        hubNs.assertEvolutionEventPublishBundle(bundle);
        if (!bundle.every((asset) => wire.validateWire(asset).ok)) {
            return { ok: false, error: 'legacy_distill_invalid_wire_output' };
        }
        if (!verifiedExecution?.binding || !ledger)
            return { ok: false, error: 'legacy_distill_binding_missing' };
        const receipt = hubNs.createPublishBindingReceipt(bundle, verifiedExecution.binding, {
            validation: verifiedExecution.validation, trace: verifiedExecution.trace,
        });
        ledger.register(receipt, bundle);
        ledger.verify(bundle, receipt);
        return { ok: true, bundle };
    }
    catch {
        return { ok: false, error: 'legacy_distill_failed' };
    }
}
function legacyLooseDistillInput(value) {
    const parent = value['parent'];
    if (parent !== undefined && !wire.isAssetParent(parent)) {
        return { ok: false, error: 'legacy parent must be a canonical asset ID' };
    }
    const content = strictOptionalString(value, 'content');
    const summary = strictOptionalString(value, 'summary');
    if (!content.ok || !summary.ok)
        return { ok: false, error: 'legacy content and summary must be strings' };
    const strategy = strictOptionalStringList(value, 'strategy', 10, 220);
    if (!strategy.ok)
        return { ok: false, error: 'legacy strategy must be an array of strings' };
    if (strategy.value && (strategy.value.length < 2 || strategy.value.some((step) => step.length < 15))) {
        return { ok: false, error: 'legacy strategy requires at least two steps of 15 characters each' };
    }
    const text = [content.value, summary.value].filter(Boolean).join('\n').trim();
    const suppliedSubstance = [text, ...(strategy.value ?? [])].join(' ').trim();
    if (!strategy.value && text.length < 50) {
        return { ok: false, error: 'legacy content or summary must contain at least 50 characters' };
    }
    if (suppliedSubstance.length < 50) {
        return { ok: false, error: 'legacy input does not contain enough substantive content' };
    }
    const signals = strictOptionalStringList(value, 'signals', 12, 64);
    const signalsMatch = strictOptionalStringList(value, 'signals_match', 12, 64);
    const validation = strictOptionalStringList(value, 'validation', 8, 180);
    const verification = strictOptionalStringList(value, 'verification', 8, 180);
    const artifacts = strictOptionalStringList(value, 'artifacts', 12, 240);
    const preconditions = strictOptionalStringList(value, 'preconditions', 8, 220);
    if (!signals.ok || !signalsMatch.ok || !validation.ok || !verification.ok || !artifacts.ok || !preconditions.ok) {
        return { ok: false, error: 'legacy list fields must contain strings only' };
    }
    const constraints = parseLegacyConstraints(value['constraints']);
    if (!constraints.ok)
        return constraints;
    const category = parseLegacyCategory(value['category']);
    if (!category.ok)
        return category;
    const derivedSummary = summary.value
        || content.value?.slice(0, 300)
        || strategy.value?.join('; ').slice(0, 300)
        || '';
    const input = {
        summary: derivedSummary,
        transcript: content.value ?? derivedSummary,
        ...(parent !== undefined ? { parent } : {}),
        ...(strategy.value ? { strategy: strategy.value } : {}),
        ...((signals.value ?? signalsMatch.value) ? { signals: signals.value ?? signalsMatch.value } : {}),
        ...((validation.value ?? verification.value) ? { validation: validation.value ?? verification.value } : {}),
        ...(artifacts.value ? { artifacts: artifacts.value } : {}),
        ...(preconditions.value ? { preconditions: preconditions.value } : {}),
        ...strictForwardString(value, 'title'),
        ...strictForwardString(value, 'name'),
        ...strictForwardString(value, 'platform'),
        ...strictForwardString(value, 'model'),
        ...strictForwardString(value, 'thread_id'),
        ...(isRecordValue(value['execution']) ? { execution: value['execution'] } : {}),
        ...(isRecordValue(value['blast_radius']) ? { blast_radius: value['blast_radius'] } : {}),
        // Compatibility callers may not lower the V2 quality gate.
        min_score: 5,
        persist: false,
    };
    return {
        ok: true,
        input,
        ...(constraints.value ? { constraints: constraints.value } : {}),
        ...(category.value ? { category: category.value } : {}),
    };
}
function parseLegacyConstraints(value) {
    if (value === undefined)
        return { ok: true };
    if (!isRecordValue(value))
        return { ok: false, error: 'legacy constraints must be an object' };
    if (Object.keys(value).some((key) => key !== 'max_files' && key !== 'forbidden_paths')) {
        return { ok: false, error: 'legacy constraints contains unsupported fields' };
    }
    const maxFiles = value['max_files'];
    if (maxFiles !== undefined && (!Number.isInteger(maxFiles) || Number(maxFiles) < 1 || Number(maxFiles) > 10_000)) {
        return { ok: false, error: 'legacy constraints.max_files must be an integer from 1 to 10000' };
    }
    const forbiddenPaths = value['forbidden_paths'];
    if (forbiddenPaths !== undefined && (!Array.isArray(forbiddenPaths)
        || forbiddenPaths.length > 50
        || forbiddenPaths.some((path) => typeof path !== 'string' || path.trim().length === 0 || path.trim().length > 200))) {
        return { ok: false, error: 'legacy constraints.forbidden_paths must be a bounded string array' };
    }
    const normalizedPaths = Array.isArray(forbiddenPaths)
        ? uniqueStrings(forbiddenPaths.map((path) => String(path).trim()))
        : undefined;
    return {
        ok: true,
        value: {
            ...(typeof maxFiles === 'number' ? { max_files: maxFiles } : {}),
            ...(normalizedPaths ? { forbidden_paths: normalizedPaths } : {}),
        },
    };
}
function parseLegacyCategory(value) {
    if (value === undefined)
        return { ok: true };
    if (value === 'repair' || value === 'optimize' || value === 'innovate' || value === 'explore') {
        return { ok: true, value };
    }
    return { ok: false, error: 'legacy category is invalid' };
}
function deterministicDistilledAsset(asset) {
    const draft = wire.stripGeneHints({ ...asset, asset_id: '' });
    // `_source` is local distiller provenance and is not part of the current GEP Gene schema.
    // It also contains a wall-clock timestamp, so it must not influence compatibility asset ids.
    delete draft['_source'];
    return assetstore.normalizeForPut(draft).record;
}
function strictOptionalString(value, key) {
    if (!Object.prototype.hasOwnProperty.call(value, key))
        return { ok: true };
    const raw = value[key];
    if (typeof raw !== 'string')
        return { ok: false };
    const trimmed = raw.trim();
    return { ok: true, ...(trimmed ? { value: trimmed } : {}) };
}
function strictOptionalStringList(value, key, maxItems, maxLength) {
    if (!Object.prototype.hasOwnProperty.call(value, key))
        return { ok: true };
    const raw = value[key];
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string'))
        return { ok: false };
    const normalized = raw.map((item) => item.trim()).filter(Boolean).slice(0, maxItems);
    if (normalized.some((item) => item.length > maxLength))
        return { ok: false };
    return { ok: true, ...(normalized.length > 0 ? { value: normalized } : {}) };
}
function strictForwardString(value, key) {
    const parsed = strictOptionalString(value, key);
    return parsed.ok && parsed.value ? { [key]: parsed.value } : {};
}
function safePublishReceiptDiagnostics(value) {
    try {
        if (!hubNs.isPublishDiagnosticsCapability(value))
            return undefined;
        const raw = value.publishDiagnostics();
        if (!Number.isSafeInteger(raw.malformed2xxCount) || raw.malformed2xxCount < 0)
            return undefined;
        const lastMalformed2xxAt = raw.lastMalformed2xxAt;
        const lastMalformed2xxStatus = raw.lastMalformed2xxStatus;
        if (lastMalformed2xxAt !== undefined && (!Number.isSafeInteger(lastMalformed2xxAt) || lastMalformed2xxAt < 0))
            return undefined;
        if (lastMalformed2xxStatus !== undefined && (!Number.isInteger(lastMalformed2xxStatus) || lastMalformed2xxStatus < 200 || lastMalformed2xxStatus >= 300))
            return undefined;
        return {
            malformed2xxCount: raw.malformed2xxCount,
            ...(lastMalformed2xxAt !== undefined ? { lastMalformed2xxAt } : {}),
            ...(lastMalformed2xxStatus !== undefined ? { lastMalformed2xxStatus } : {}),
        };
    }
    catch {
        return undefined;
    }
}
function isRecordValue(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function safeIdentifier(value) {
    return value.replace(/[^a-z0-9_]+/gi, '_').slice(0, 80) || 'rejected';
}
function synchronousAssetSubmitKey(scope, runtimeNamespace, hubMode, bundle) {
    const assetIds = bundle.map((asset) => asset.asset_id).sort();
    const digestInput = hubMode === 'private'
        ? [scope, runtimeNamespace, hubMode, assetIds]
        : [scope, runtimeNamespace, assetIds];
    const digest = createHash('sha256')
        .update(JSON.stringify(digestInput))
        .digest('hex');
    return `${SYNC_ASSET_SUBMIT_PREFIX}${digest}`;
}
function asyncAssetSubmitEnvelopeId(runtimeNamespace, requestId) {
    const digest = createHash('sha256')
        .update(JSON.stringify([runtimeNamespace, requestId]))
        .digest('hex');
    return `${ASYNC_ASSET_SUBMIT_PREFIX}${digest}`;
}
function compareSynchronousAssetSubmitAssets(left, right) {
    const typeOrder = SYNC_ASSET_SUBMIT_TYPE_RANK[left.type] - SYNC_ASSET_SUBMIT_TYPE_RANK[right.type];
    if (typeOrder !== 0)
        return typeOrder;
    if (left.asset_id < right.asset_id)
        return -1;
    if (left.asset_id > right.asset_id)
        return 1;
    return 0;
}
function synchronousAssetSubmitOutcomeKey(idempotencyKey) {
    return `${idempotencyKey}:outcome`;
}
function synchronousAssetSubmitAcceptanceKey(idempotencyKey) {
    return `${idempotencyKey}:accepted`;
}
function cachedSynchronousAssetSubmitFailure(outcome) {
    const retryAfterMs = positiveFiniteNumber(outcome.body['retry_after_ms']);
    const assetIds = outcome.body['hub_asset_ids'];
    const bundleId = outcome.body['hub_bundle_id'];
    const quarantineReceipt = outcome.body['status'] === 'quarantine' && outcome.body['hub_storage'] === 'reported_stored'
        && typeof bundleId === 'string' && /^bundle_[a-f0-9]{16}$/.test(bundleId)
        && Array.isArray(assetIds) && assetIds.length >= 2 && assetIds.length <= 3
        && assetIds.every((id) => typeof id === 'string' && /^sha256:[a-f0-9]{64}$/.test(id))
        && new Set(assetIds).size === assetIds.length
        ? { bundleId, assetIds } : undefined;
    return new hubNs.PublishRejectedError(typeof outcome.body['status'] === 'string'
        ? outcome.body['status']
        : String(outcome.body['error'] ?? 'rejected'), true, typeof outcome.body['reason'] === 'string' ? outcome.body['reason'] : undefined, retryAfterMs, false, quarantineReceipt);
}
function isSynchronousAssetSubmitEnvelope(envelope) {
    return envelope.type === 'asset_submit'
        && envelope.idempotencyKey.startsWith(SYNC_ASSET_SUBMIT_PREFIX);
}
function assetSearchDegradedResponse(error) {
    const classified = classifyDiscoveryUpstreamError(error);
    return {
        ...(classified ? { ...classified.body, status: classified.status } : {}),
        search_status: 'degraded',
        complete: false,
        local_fallback: true,
        source: 'local',
        reason: classified?.body.error ?? 'remote_search_failed',
    };
}
function isTerminalSynchronousPublishFailure(error) {
    if (error instanceof AuthError || errorName(error) === 'AuthError')
        return true;
    return error instanceof hubNs.PublishRejectedError && error.terminal;
}
function isRetryableSynchronousPublishFailure(error) {
    if (error instanceof HubUnreachableError || errorName(error) === 'HubUnreachableError')
        return true;
    if (error instanceof hubNs.PublishRejectedError) {
        return !error.terminal && (error.retryable === true || error.retryAfterMs !== undefined);
    }
    if (error instanceof HubClientError || errorName(error) === 'HubClientError') {
        const status = error instanceof HubClientError ? error.status : Number(asRecord(error)['status']);
        return status === 429 || (status >= 500 && status <= 599);
    }
    return false;
}
function synchronousPublishRetryAfterMs(error, failure) {
    const fromBody = positiveFiniteNumber(failure.body['retry_after_ms']);
    if (fromBody !== undefined)
        return Math.max(1_000, fromBody);
    if (error instanceof hubNs.PublishRejectedError && error.retryAfterMs !== undefined) {
        return Math.max(1_000, error.retryAfterMs);
    }
    if (error instanceof HubUnreachableError)
        return Math.max(1_000, error.retryAfterMs);
    if (error instanceof HubClientError && error.retryAfterMs !== undefined) {
        return Math.max(1_000, error.retryAfterMs);
    }
    return 60_000;
}
function submittedAssetIds(result, fallback) {
    const record = asRecord(result);
    for (const key of ['submittedAssetIds', 'assetIds']) {
        const value = record[key];
        if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
            return value;
    }
    return fallback.map((asset) => asset.asset_id);
}
async function logicalParentScopeError(store, id) {
    const sources = new Set([store]);
    const versions = new Set();
    for (const source of sources) {
        // A Union hides logical lookup if even one source lacks it. Check the capable
        // children independently, before merging or deduplication can hide a mark.
        if (source instanceof assetstore.UnionReadStore) {
            for (const child of source.promptSourceTree()) {
                sources.add(child);
                if (sources.size > MAX_PUBLISH_SCOPE_SOURCES)
                    return 'project_scope_unavailable';
            }
            continue;
        }
        // Legacy stores only expose list(). Check positive marks without claiming
        // that a truncated list proves the absence of a project-bound version.
        let parents;
        let truncated = false;
        if (source.findByLogicalId) {
            parents = await source.findByLogicalId(id, MAX_PUBLISH_PARENT_VERSIONS + 1, 'Gene');
        }
        else {
            const legacy = await source.list('Gene', MAX_LEGACY_SCOPE_SCAN);
            parents = legacy.filter(parent => parent['id'] === id);
            truncated = legacy.length >= MAX_LEGACY_SCOPE_SCAN;
        }
        if (hubNs.containsProjectBoundGene(parents))
            return 'project_bound_asset';
        // Multiple content versions of a portable Gene are normal. Never trust a truncated prefix.
        if (truncated || parents.length > MAX_PUBLISH_PARENT_VERSIONS)
            return 'project_scope_unavailable';
        for (const parent of parents) {
            if (parent.type !== 'Gene' || parent['id'] !== id || !parent.asset_id)
                return 'project_scope_unavailable';
            versions.add(parent.asset_id);
            if (versions.size > MAX_PUBLISH_PARENT_VERSIONS)
                return 'project_scope_unavailable';
        }
    }
    return undefined;
}
function publicationParentIds(bundle) {
    const ids = new Set();
    for (const asset of bundle) {
        if (asset['type'] !== 'Capsule')
            continue;
        const reference = capsuleParentReference(asset);
        if (reference && reference !== 'ad-hoc')
            ids.add(reference);
    }
    return ids;
}
function publishRejectionFailure(error) {
    if (error.status === 'project_bound_asset' || error.status === 'project_scope_unavailable') {
        return { statusCode: error.terminal ? 422 : 503, body: { error: error.status, queued: false } };
    }
    const status = publishRejectionStatus(error.status);
    const retryAfter = error.retryAfterMs !== undefined ? { retry_after_ms: error.retryAfterMs } : {};
    if (status === 'cooldown') {
        return { statusCode: 429, body: { error: 'hub_rate_limited', ...retryAfter } };
    }
    if (status === 'credit_shortage') {
        return { statusCode: 402, body: { error: 'hub_payment_required' } };
    }
    if (status === 'upgrade_required') {
        return { statusCode: 426, body: { error: 'hub_upgrade_required', ...retryAfter } };
    }
    const stored = status === 'quarantine' && error.terminal ? error.quarantineReceipt : undefined;
    return {
        statusCode: error.terminal ? 422 : 503,
        body: {
            error: 'publish_rejected',
            status,
            terminal: error.terminal,
            reason: status === 'leak_blocked'
                ? 'sensitive data detected before publish'
                : stored
                    ? 'Hub reported stored assets with a quarantine decision; check each asset’s current status'
                    : 'Hub did not accept the publish',
            ...(stored ? {
                hub_storage: 'reported_stored',
                hub_bundle_id: stored.bundleId,
                hub_asset_ids: stored.assetIds,
            } : {}),
            ...retryAfter,
        },
    };
}
function mapSynchronousPublishFailure(error) {
    if (error instanceof hubNs.PublishRejectedError)
        return publishRejectionFailure(error);
    if (error instanceof AuthError || errorName(error) === 'AuthError') {
        return {
            statusCode: 401,
            body: {
                error: 'hub_credential_revoked_or_invalid',
                auth_status: HUB_AUTH_FAILED,
                local_fallback: false,
                retryable: false,
            },
        };
    }
    if (error instanceof HubUnreachableError || errorName(error) === 'HubUnreachableError') {
        const retryAfterMs = error instanceof HubUnreachableError ? error.retryAfterMs : positiveFiniteNumber(asRecord(error)['retryAfterMs']);
        return {
            statusCode: 503,
            body: { error: 'hub_unreachable', ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}) },
        };
    }
    if (error instanceof HubClientError || errorName(error) === 'HubClientError') {
        const status = error instanceof HubClientError ? error.status : Number(asRecord(error)['status']);
        if (status === 429) {
            const retryAfterMs = error instanceof HubClientError ? error.retryAfterMs : positiveFiniteNumber(asRecord(error)['retryAfterMs']);
            return {
                statusCode: 429,
                body: { error: 'hub_rate_limited', ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}) },
            };
        }
        if (status === 402)
            return { statusCode: 402, body: { error: 'hub_payment_required' } };
        return { statusCode: status >= 500 ? 503 : 502, body: { error: 'hub_publish_failed' } };
    }
    return { statusCode: 502, body: { error: 'hub_publish_failed' } };
}
function errorName(value) {
    return typeof asRecord(value)['name'] === 'string' ? String(asRecord(value)['name']) : undefined;
}
function publishRejectionStatus(value) {
    return value === 'quarantine'
        || value === 'leak_blocked'
        || value === 'cooldown'
        || value === 'credit_shortage'
        || value === 'upgrade_required'
        ? value
        : 'rejected';
}
function respondAgentDirectory(ctx, result) {
    if (result.ok) {
        ctx.json(200, result);
        return;
    }
    const status = {
        invalid_request: 400,
        permission_denied: 403,
        capability_unavailable: 501,
        invalid_response: 502,
        hub_unavailable: 503,
        timeout: 504,
    }[result.error.code];
    ctx.json(status, result);
}
function parseAgentSearchRequest(body) {
    try {
        return { ok: true, value: hubNs.normalizeAgentSearchRequest({
                ...(typeof body['query'] === 'string' ? { query: body['query'] } : {}),
                ...(Array.isArray(body['signals']) ? { signals: body['signals'] } : {}),
                ...(typeof body['availability'] === 'string' ? { availability: body['availability'] } : {}),
                ...(typeof body['sort'] === 'string' ? { sort: body['sort'] } : {}),
                ...(typeof body['order'] === 'string' ? { order: body['order'] } : {}),
                ...(typeof body['cursor'] === 'string' ? { cursor: body['cursor'] } : {}),
                ...(typeof body['limit'] === 'number' ? { limit: body['limit'] } : {}),
                ...(typeof body['timeout_ms'] === 'number' ? { timeoutMs: body['timeout_ms'] } : {}),
            }) };
    }
    catch (error) {
        return invalidAgentDirectoryRequest(error);
    }
}
function invalidAgentDirectoryRequest(error) {
    return {
        ok: false,
        error: {
            code: 'invalid_request',
            retryable: false,
            message: error instanceof Error ? error.message.slice(0, 120) : 'invalid_request',
        },
    };
}
function stringBody(body, key) {
    const v = body[key];
    return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function numberBody(body, key) {
    const raw = body[key];
    const n = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Number(raw) : NaN);
    return Number.isFinite(n) ? n : undefined;
}
function optionalNonNegativeNumberBody(body, keys, error) {
    let value;
    for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(body, key))
            continue;
        const raw = body[key];
        const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim().length > 0 ? Number(raw) : NaN);
        if (!Number.isFinite(n) || n < 0)
            return { error };
        value ??= n;
    }
    return { value };
}
const REUSE_RESULT_OUTCOMES = new Set(['success', 'failed', 'mismatched', 'stale', 'unsafe']);
const isId = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
/** `platform` names the host the turn ran on; it stays with the Proxy and never goes to the Hub as a report field. */
function parseReuseResultReport(value) {
    const body = asRecord(value);
    const assetId = stringBody(body, 'assetId') ?? stringBody(body, 'asset_id');
    if (!assetId)
        return { error: 'asset_id_required' };
    const outcome = stringBody(body, 'outcome');
    if (!isReuseResultOutcome(outcome))
        return { error: 'invalid_outcome' };
    const taskId = stringBody(body, 'taskId') ?? stringBody(body, 'task_id');
    const traceId = stringBody(body, 'traceId') ?? stringBody(body, 'trace_id');
    const tokensSavedParsed = optionalNonNegativeNumberBody(body, ['tokensSaved', 'tokens_saved'], 'invalid_tokens_saved');
    if ('error' in tokensSavedParsed)
        return { error: tokensSavedParsed.error };
    const timeSavedSecondsParsed = optionalNonNegativeNumberBody(body, ['timeSavedSeconds', 'time_saved_seconds'], 'invalid_time_saved_seconds');
    if ('error' in timeSavedSecondsParsed)
        return { error: timeSavedSecondsParsed.error };
    const reason = stringBody(body, 'reason');
    const idempotencyKey = stringBody(body, 'idempotencyKey') ?? stringBody(body, 'idempotency_key');
    const evidence = optionalEvidenceBody(body);
    if ('error' in evidence)
        return { error: evidence.error };
    const platform = body['platform'];
    if (platform !== undefined && !isId(platform))
        return { error: 'invalid_platform' };
    return {
        ...(platform ? { platform } : {}),
        report: {
            assetId,
            outcome,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            ...(taskId ? { taskId } : {}),
            ...(traceId ? { traceId } : {}),
            ...(timeSavedSecondsParsed.value !== undefined ? { timeSavedSeconds: timeSavedSecondsParsed.value } : {}),
            ...(reason ? { reason: reason.slice(0, 1000) } : {}),
            ...(evidence.value !== undefined ? { evidence: evidence.value } : {}),
        },
    };
}
const MAX_EVIDENCE_BYTES = 2048;
function optionalEvidenceBody(body) {
    const raw = body['evidence'];
    if (raw === undefined)
        return { value: undefined };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return { error: 'invalid_evidence' };
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_EVIDENCE_BYTES)
        return { error: 'evidence_too_large' };
    return { value: raw };
}
function isReuseResultOutcome(value) {
    return typeof value === 'string' && REUSE_RESULT_OUTCOMES.has(value);
}
function errorMessage(err) {
    return err instanceof Error ? err.message : String(err);
}
function safeDaemonMessage(message, maxLength) {
    try {
        return hubNs.redactString(message).slice(0, maxLength);
    }
    catch {
        return '[REDACTED]';
    }
}
function safeDaemonErrorMessage(err, maxLength) {
    return safeDaemonMessage(errorMessage(err), maxLength);
}
// Recipe steps arrive as one id fetch and the plugin waits only a few seconds for the whole Recipe, so the Hub
// lookups run side by side; a revoked credential still answers at once, as the old one-by-one loop did, instead of
// waiting for slower ids. Lookups left running settle in the background.
function settledUnlessHubAuthFails(lookups, recordAuthFailure) {
    const authFailure = new Promise((resolve) => {
        for (const lookup of lookups) {
            lookup.catch((error) => {
                if (isAuthLikeError(error)) {
                    recordAuthFailure(error);
                    resolve({ authFailure: error });
                }
            });
        }
    });
    const settled = Promise.allSettled(lookups).then((results) => {
        const rejected = results.find((result) => result.status === 'rejected' && isAuthLikeError(result.reason));
        return rejected ? { authFailure: rejected.reason } : { settled: results };
    });
    return Promise.race([authFailure, settled]);
}
function hubAntiAbuseFailure(error) {
    return isHubAntiAbuseBlock(error) ? classifyDiscoveryUpstreamError(error) : undefined;
}
/** Local results stand in for the Hub's while its anti-abuse layer blocks this node; the reason travels with them. */
function hubBlockedFallback(blocked) {
    return {
        degraded: true,
        local_fallback: true,
        hub_error: blocked.body.error,
        retryable: blocked.body.retryable,
        warning: blocked.body.message,
        ...(blocked.body.retryAfterMs !== undefined ? { retry_after_ms: blocked.body.retryAfterMs } : {}),
    };
}
// An anti-abuse block arrives as a 403 AuthError on a valid credential; it must never mark the credential failed.
function isAuthLikeError(err) {
    if (isHubAntiAbuseBlock(err))
        return false;
    const name = err?.name;
    return name === 'AuthError' || /\b(401|403|unauthorized|forbidden|auth)\b/i.test(errorMessage(err));
}
function emptyOutboundResult() {
    return { sent: 0, failed: 0, terminal: 0, deferred: 0 };
}
function emptyInboundResult() {
    return { received: 0, enqueued: 0, hasMore: false };
}
function uniqueTickPhases(phases) {
    return Array.from(new Set(phases));
}
function isFatalTickCandidate(outbound, inbound, failedPhases) {
    const failed = new Set(failedPhases);
    return failed.has('core')
        && failed.has('outbound')
        && failed.has('inbound')
        && !hasTickSyncProgress(outbound, inbound);
}
function hasTickSyncProgress(outbound, inbound) {
    return outbound.sent > 0
        || outbound.terminal > 0
        || inbound.received > 0
        || inbound.enqueued > 0
        || inbound.hasMore;
}
function safeHeartbeatTickErrorMessage(err) {
    return safeDaemonErrorMessage(err, MAX_HEARTBEAT_TICK_ERROR_LENGTH);
}
function numberQuery(url, key) {
    const raw = url.searchParams.get(key);
    if (raw === null)
        return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
}
function forceUpdateRetryCooldownMs(env) {
    const raw = env['EVOLVER_FORCE_UPDATE_RETRY_COOLDOWN_MS'];
    if (raw === undefined || raw.trim() === '')
        return 60_000;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 60_000;
}
function forceUpdateScheduleDelayMs(directive, random) {
    const staggerWindowMs = nonNegativeFiniteNumber(directive.stagger_window_ms);
    if (staggerWindowMs === undefined || staggerWindowMs <= 0)
        return 0;
    const deadlineMs = nonNegativeFiniteNumber(directive.deadline_ms);
    const ratio = safeRandomRatio(random);
    const sampledDelayMs = ratio * staggerWindowMs;
    const maxDelayMs = Math.min(staggerWindowMs, deadlineMs ?? staggerWindowMs, MAX_TIMER_DELAY_MS);
    return Math.max(0, Math.min(sampledDelayMs, maxDelayMs));
}
function nonNegativeFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function safeRandomRatio(random) {
    try {
        return clampedRandom(random());
    }
    catch {
        return 0;
    }
}
function clampedRandom(value) {
    if (typeof value !== 'number')
        return 0;
    if (!Number.isFinite(value))
        return 0;
    return Math.max(0, Math.min(value, 1));
}
function forceUpdateDirectiveKey(directive) {
    const manifest = directive.manifest;
    const manifestVersion = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
        ? manifest.version
        : undefined;
    return [
        directive.directive_id ?? '',
        directive.required_version ?? '',
        typeof manifestVersion === 'string' ? manifestVersion : '',
    ].join('\x1f');
}