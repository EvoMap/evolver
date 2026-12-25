import { mailbox, hub as hubNs, shadow as shadow_, assetstore, util } from '@evomap/evolver-core';
import { SyncEngine, type OutboundResult, type InboundResult } from '../sync/engine.js';
import { LifecycleManager, type HelloLifecycleMode, type HelloResult, type HeartbeatOptions, type HeartbeatResult, type HeartbeatTickResult } from '../lifecycle/manager.js';
import { DEFAULT_IPC_PORT } from './ipcConfig.js';
import { type SelfUpdateDeps } from '../selfUpdate/executor.js';
import type { AtpOrderConsentGate } from './atpConsent.js';
import type { PrivateBoundReuseFeedback } from '../private/adapterLoader.js';
import { type ReuseTallies } from './localRecall.js';
import { type VerificationPlan } from './backgroundCuration.js';
import { type VerificationFailure } from './verificationFailure.js';
import { type PublishRecallVerifierPort } from './publishRecallVerifier.js';
type HubCapability = hubNs.HubCapability;
type AssetStoreProvider = assetstore.AssetStoreProvider;
type ConversationDistillExecutionVerifier = (input: hubNs.ConversationDistillInput, signal: AbortSignal) => Promise<hubNs.ConversationDistillVerifiedExecution | VerificationFailure | null>;
export { DEFAULT_IPC_PORT };
export type HubAuthFailurePolicy = 'deny' | 'warn';
export declare function resolveHubAuthFailurePolicy(env?: Record<string, string | undefined>): HubAuthFailurePolicy;
export interface ProxyDaemonDeps {
    /** The host agents and plugins served lately; each request's `x-evomap-client-*` headers update it. */
    recentClients?: hubNs.RecentClients;
    triggerFeedback?: import('@evomap/evolver-core').exec.TriggerFeedbackLocalFacade;
    recipeExecutionDirectory?: string;
    /** operator配置，不能由单次搜索请求关闭。 */
    benchmarkId?: string;
    sourceProvenance?: assetstore.ProvenanceStore;
    /** 自定义provider须显式提供本pool的资格账本；缺账本不等于没有审核记录。 */
    sourceReview?: assetstore.ReviewLedger;
    hub: HubCapability;
    /** Identity actually presented by the connected Hub runtime; terminal lifecycle state is scoped to it. */
    currentNodeId?: () => string | undefined;
    /** The private adapter must identify its effective endpoint/principal and atomically enforce
     * that same identity at send time. A status-only fingerprint cannot prevent a route switch. */
    boundReuseFeedback?: PrivateBoundReuseFeedback;
    /** Immutable Hub selection for IPC callers that must fail closed across public/private runtimes. */
    hubMode?: 'public' | 'private';
    /** Effective Hub base URL reported on GET /proxy/status. */
    hubUrl?: string;
    /** Origin of the active Hub selection reported on GET /proxy/status. */
    hubSource?: 'phub_active' | 'env_file' | 'env' | 'default';
    /** Graceful restart callback triggered by authenticated POST /proxy/restart. */
    onRestartRequested?: () => void;
    /** 二选一: 传 storePath 让 ProxyDaemon 建 store, 或传已建 store(供 hub senderId 共享同一 node_id). */
    storePath?: string;
    store?: mailbox.MailboxStore;
    ipcToken: string;
    ipcPort?: number;
    ipcHost?: string;
    runtimeNamespace?: string;
    now?: () => number;
    /** Hub lifecycle heartbeat cadence. LifecycleManager applies its 30s safety floor and backoff policy. */
    heartbeatIntervalMs?: number;
    /** Remote asset-search cache TTL. Local asset-store reads are never cached. */
    assetSearchCacheTtlMs?: number;
    /** Maximum number of remote asset-search results cached by this daemon. */
    assetSearchCacheMax?: number;
    /** Time after cache expiry during which a rate-limited search may serve stale remote results. */
    assetSearchStaleGraceMs?: number;
    /** Hub auth/revocation behavior. Default deny prevents cached local assets from hiding revoked credentials. */
    hubAuthFailurePolicy?: HubAuthFailurePolicy;
    /** Maximum time the compatibility HTTP request waits before returning a durable pending receipt. */
    assetSubmitResponseTimeoutMs?: number;
    /** Random source for heartbeat force_update staggering. Defaults to Math.random; tests inject a deterministic value. */
    random?: () => number;
    /** 注入 adapter 的 /a2a/hello + heartbeat wire 调用(M6-6 提供; M6-4 测试用 fake). evolverVersion 随报供 hub 观测. */
    hello: (opts: {
        rotate: boolean;
        evolverVersion?: string;
    }) => Promise<HelloResult>;
    heartbeat: (opts?: HeartbeatOptions) => Promise<HeartbeatResult>;
    helloMode?: HelloLifecycleMode;
    lockPath?: string;
    /** M8 shadow: 'shadow'=publish/settle/push/complete/fail 只记录不执行(默认 enforce 正常). */
    shadowMode?: shadow_.ShadowMode;
    shadowSink?: shadow_.ShadowSink;
    /** 本地资产库: 支撑 /asset/* 与 /conversation/distill 的 Proxy MCP 兼容端点. */
    assetStore?: AssetStoreProvider;
    /** 未显式传 assetStore 时, 用该目录创建 LocalJsonlProvider; 缺省跟随 storePath 同目录. */
    assetStoreDir?: string;
    /**
     * `manual` makes `start()` refuse unless the node's publish policy is manual, and pins this process to manual for its
     * whole life: a later flip of the shared policy file to `auto` cannot enable background publishing here.
     */
    requirePublishPolicy?: assetstore.RequiredPublishPolicy;
    /** Reuse counts that rank local recall; defaults to the hosts' records in root_events. */
    localReuseTallies?: ReuseTallies;
    /** How long a text recall waits for the local store before leaving it out of this turn. */
    localRecallTimeoutMs?: number;
    /** 可选 ATP 兼容路由实现. ProxyDaemon 只依赖窄接口; public/private adapter 在 bin 层装配. */
    atp?: AtpProxyClient;
    /** Consent gate for local /atp/order spend attempts. Missing gate fails closed. */
    atpOrderConsent?: AtpOrderConsentGate;
    /** Rate and credit budget policy for /bounty/from-miss escalation. Defaults to free-only fail-closed limits. */
    bountyBudget?: Partial<hubNs.BountyBudgetConfig>;
    /**
     * #108 自更新执行配置. 缺省 = 不接(force_update 入站只标完成, 不下载/不重启 — 半成品通道默认 OFF 的风险闸).
     * 提供时, force_update 入站经 core handler → executeForceUpdate(decide→verify→replace→restart).
     * download/atomicReplace/restart 是注入 I/O seam(bin 接真实, 测试用 fake); policy=off 时永不落地.
     */
    selfUpdate?: Omit<SelfUpdateDeps, 'currentVersion'> & {
        currentVersion?: string;
    };
    /** 当前 evolver 版本(getCurrentVersion); 随 hello/heartbeat 上报 hub(fleet 观测) + 喂 decideUpdate 的 current. */
    evolverVersion?: string;
    /** Best-effort hook for repairing local discovery state after a failed IPC auth attempt. */
    onIpcAuthFailure?: () => void;
    /** Best-effort hook after IPC is listening but before initial hello can block on Hub I/O. */
    onIpcListen?: (port: number) => void;
    /** Optional LLM trace backfill source. The daemon uses the shared mailbox store to continue bounded drains after outbound capacity frees. */
    traceBackfill?: {
        dir: string;
        env?: NodeJS.ProcessEnv;
    };
    /** V1 collaboration task operations are synchronous; tests may shorten the Hub timeout. */
    collaborationOperationTimeoutMs?: number;
    /** Optional test/composition seam. Production defaults to the restart-safe verifier backed by this daemon's store. */
    publishRecallVerifier?: PublishRecallVerifierPort;
    /** Optional deterministic sanitizer environment for composition tests. Production omits this to scan process.env. */
    publishSanitizeEnv?: Record<string, string | undefined>;
    /**
     * 宿主专属的真实执行验证器。缺失时，conversation distill 只能返回草稿，绝不持久化或排队发布。
     */
    publishExecutionVerifier?: ConversationDistillExecutionVerifier;
    /** Builds a verifier bound to one validation copy; the background curation pass verifies each Gene in its own copy. */
    publishVerifierForRoot?: (root: string, plan?: VerificationPlan) => ConversationDistillExecutionVerifier;
    /** 验证器响应的硬超时，防止发布请求因宿主执行器挂起而永久占用连接。 */
    publishExecutionVerifierTimeoutMs?: number;
}
export interface ProxyTickReport {
    outbound: OutboundResult;
    inbound: InboundResult;
    heartbeat?: HeartbeatTickResult;
    errors?: ProxyTickError[];
    failedPhases?: ProxyTickPhase[];
    fatalCandidate?: boolean;
}
export type ProxyTickPhase = 'core' | 'outbound' | 'inbound' | 'heartbeat';
export interface ProxyTickError {
    phase: ProxyTickPhase;
    message: string;
}
export interface ProxyHealth {
    pid: number;
    processStartIdentity: util.FileLockProcessStartIdentity | null;
    running: boolean;
    ipcListening: boolean;
    lifecycleArmed: boolean;
    nodeId?: string;
    lastWriteAt: number;
    lastTickAt?: number;
    nextTickDueAt?: number;
    consecutiveFailures: number;
}
export interface AtpProxyClient {
    placeOrder(opts: {
        capabilities: readonly string[];
        budget?: number;
        routingMode?: string;
        verifyMode?: string;
        question?: string;
        signals?: readonly string[];
        minReputation?: number;
    }): Promise<unknown>;
    submitDelivery(orderId: string, proofPayload?: unknown): Promise<unknown>;
    verifyDelivery(orderId: string, action?: string): Promise<unknown>;
    settleOrder(orderId: string): Promise<unknown>;
    disputeOrder(orderId: string, reason: string): Promise<unknown>;
    getMerchantTier(nodeId?: string): Promise<unknown>;
    getOrderStatus(orderId: string): Promise<unknown>;
    listProofs(opts?: {
        nodeId?: string;
        role?: string;
        status?: string;
        limit?: number;
    }): Promise<unknown>;
    getAtpPolicy(): Promise<unknown>;
}
/**
 * ProxyDaemon(M6-4) 装配层: 把 core(MailboxStore/Dispatcher/MailboxDaemon/IpcServer) +
 * HubBindings(M6-1) + SyncEngine(M6-2) + LifecycleManager(M6-3) 拼成系统级 proxy.
 * 职责分工(避免双 claim): MailboxDaemon 只 pump 'core'(本地确定性); proxy 出站归 SyncEngine.syncOutbound;
 * inbound 由 SyncEngine.syncInbound 从 hub 拉; agent 消息留给 runtime 经 IPC claim.
 */
export declare class ProxyDaemon {
    private readonly deps;
    readonly store: mailbox.MailboxStore;
    readonly dispatcher: mailbox.Dispatcher;
    readonly daemon: mailbox.MailboxDaemon;
    readonly sync: SyncEngine;
    readonly lifecycle: LifecycleManager;
    private readonly assetStore;
    private readonly localReuseTallies;
    private readonly localRecallTimeoutMs;
    private localRecallStartedAt;
    private localReadsOutstanding;
    private readonly localRecallCleanup;
    private readonly benchmark;
    private readonly sourceProvenance;
    private readonly sourceReview;
    private readonly referenceStore;
    private readonly remoteAssetById;
    private readonly reuseResultReporter;
    private readonly trialControlReporter;
    private readonly reviewSubmitter;
    private readonly reviewHistory;
    private readonly reuseNegativeStreaks;
    private readonly reuseAutoQuarantineSeenTasks;
    private readonly pendingRealtimeQuarantines;
    private readonly pendingAuditQuarantines;
    private readonly auditUnobserved;
    private readonly deferredReuseEvidence;
    private readonly bufferedReuseEvidence;
    private readonly bufferedAuditChanges;
    private reuseRetryCheckpoint;
    private reuseRetryCheckpointObserved;
    private reuseRetryCheckpointUnavailable;
    private readonly deliveredReviewAssets;
    private readonly validator;
    private readonly atp;
    private readonly bountyBudget;
    private readonly bountyConsent;
    private readonly collaborationFacade;
    private readonly publishRecallVerifier;
    private readonly proxyHandler;
    private readonly hub;
    private readonly recipeGovernance;
    private readonly recipeComposeStarted;
    private ipc;
    private readonly now;
    private readonly random;
    private readonly assetSearchCacheTtlMs;
    private readonly assetSearchCacheMax;
    private readonly assetSearchStaleGraceMs;
    private readonly assetSubmitResponseTimeoutMs;
    private readonly hubAuthFailurePolicy;
    private readonly synchronousAssetSubmitScope;
    private readonly publishBindingLedger;
    private readonly shadowMode;
    private readonly assetSearchCache;
    private readonly assetSearchInflight;
    private readonly synchronousAssetSubmitInflight;
    private assetSearchCooldownUntil;
    private nextHeartbeatAt;
    private heartbeatFailures;
    private heartbeatGeneration;
    /** Resolver for an in-flight runner sleep(); set while sleeping, called to wake early on poke. */
    private wakeRunnerResolve;
    /** A poke that arrived between ticks (no sleep in flight) parks the wake here so it is not lost. */
    private wakeRunnerPending;
    private started;
    private readonly verificationContexts;
    private readonly distillOutcomes;
    private readonly hubTrials;
    private lastRouteAt;
    private curationTimer;
    private lastCurationAt;
    private curationRunning;
    private curationInFlight;
    private lastFailedQueueAt;
    private failedQueueInFlight;
    /** Why each curation queue's last due pass did not finish, for /proxy/status; see CurationStatus.publish_pass_error. */
    private readonly curationPassErrors;
    private tickInFlight;
    private feedbackRecovery;
    private lifecycleArmed;
    private lastTickAt;
    private readonly runtimeProcessIdentity;
    private nextTickDueAt;
    private consecutiveTickFailures;
    private storeClosed;
    private forceUpdateTriggerInFlight;
    private forceUpdateLastTriggeredAt;
    private forceUpdateLastTriggeredKey;
    private pendingForceUpdateDirective;
    private forceUpdateTimer;
    private scheduledForceUpdateKey;
    private traceBackfillDraining;
    private loopWakeHandler;
    /** 守护进程停止时取消宿主验证。 */
    private publishAbortController;
    constructor(deps: ProxyDaemonDeps);
    /**
     * core handler(确定性, 不经 agent): 目前只接 force_update(#108). 其他 core 类型(asset_publish_result/
     * feature_flag_update)仍由 Material/上层处理, 这里 no-op 标完成. force_update 仅当装配了 selfUpdate 才执行;
     * 否则只标完成(不下载/不重启 — 默认 OFF 风险闸). 永不抛: 失败转结构化 telemetry, daemon 续跑旧版本.
     */
    private handleCore;
    private recordTickError;
    /** 启动: 锁 + IPC 监听 + 初次 hello. 返回 IPC 端口. */
    start(): Promise<number>;
    private scheduleCuration;
    private curateWhenIdle;
    /** The failed queue runs beside the publish queue, never behind it: one slow rerun cannot hold the next publication. */
    private curateFailedQueueWhenIdle;
    private executeFailedQueuePass;
    /**
     * Keep why a due pass of this queue held its Genes or stopped short until that queue's next pass finishes. The tick
     * error alone is not enough: the next successful Hub sync or lifecycle hello/heartbeat clears sync:last_error, so a
     * reason written once per curation interval was gone from /proxy/status within about a minute.
     */
    private holdCurationPass;
    private failCurationPass;
    private curationDeps;
    private executeCurationPass;
    private curationReuseOptions;
    private publicationScopeError;
    private assertRequiredPublishPolicy;
    private publishMode;
    private enqueueVerifiedDistillation;
    private trackStoredDraft;
    private enqueueDraftCandidate;
    /** The control arm of a Hub trial: a turn the Hub's trial Gene was withheld from, settled by its check or a follow-up. */
    private recordTrialControl;
    /** An allocation the Hub took a report for is never named again, so a later turn's report cannot claim it. */
    private relayReuseResult;
    /** A failure to reach the Hub stays retryable. */
    private relayTrialControl;
    private enqueueDistillPublication;
    private atomicDistillReplayStatus;
    private registerDistillPublication;
    private distillPublicationEnvelope;
    private listenIpc;
    private drainTriggerFeedbackRecovery;
    /** 单轮: core pump/TTL/wake + proxy 出站 + hub 入站 + 到点心跳. */
    tick(): Promise<ProxyTickReport>;
    private runTick;
    /** 下一轮建议延时: inbound 背压/idle 与 outbound pending cadence 取更快者. */
    nextDelay(last: InboundResult): number;
    setWakeHandler(wake: (() => void) | undefined): void;
    setExpectedNextTick(delayMs: number | undefined): void;
    notifyNewOutbound(): void;
    /**
     * Expedite the next heartbeat: clear the failure backoff, mark the heartbeat due now, and wake an
     * in-flight runner sleep() so the next tick runs immediately. Wake-on-event for the pull-based
     * loop — the interruptible sleep() lets this preempt a long backoff wait the way V1's timer-driven
     * loop did (which armed a 0ms timer). The generation bump prevents a tick that was already in
     * flight from overwriting this reschedule. No-op until the daemon is started.
     */
    pokeHeartbeatLoop(): void;
    /**
     * Interruptible delay for the resident runner loop (bin/evolver-proxy.ts): resolves after `ms`, OR
     * immediately when pokeHeartbeatLoop() fires while sleeping. A poke that lands between ticks (before
     * the next sleep starts) sets wakeRunnerPending so the wake is not lost. The timer is unref'd so it
     * never keeps the process alive on its own.
     */
    sleep(ms: number): Promise<void>;
    private wakeRunner;
    health(): ProxyHealth;
    stop(): Promise<void>;
    private drainBackgroundWork;
    private closeIpc;
    private closeIpcBestEffort;
    private closeStoreOnce;
    private drainProxyTraceBackfill;
    private recordHeartbeatResult;
    private recordHeartbeatTickException;
    private executeAndReportForceUpdate;
    private triggerForceUpdateFromHeartbeat;
    private startForceUpdateExecution;
    private reportPendingForceUpdate;
    private stateNumber;
    private hubAuthFailed;
    private markHubAuthFailed;
    private hubAuthFailureBody;
    private localSearchAssets;
    private qualifyAssets;
    private respondAssetSearch;
    private recordBountyMiss;
    private qualifyFetch;
    /** A Hub trial needs this Proxy to relay the turn's control report and to name the injection in its reuse report. */
    private runsHubTrials;
    private recallAssets;
    private retryLocalRecallCleanup;
    private localRecall;
    private localFetchAssets;
    private recallAdmission;
    private readRecallReview;
    private reviewFetchPreflightError;
    private rememberDeliveredReviewAsset;
    private afterReuseResultRecorded;
    private rememberAcceptedReuseEvidence;
    private persistReuseSuccess;
    private applyAcceptedNegativeEvidence;
    private retryDeferredReuseEvidence;
    private retryPendingReuseQuarantines;
    private reconcileCommittedAuditQuarantines;
    private retryRealtimeQuarantine;
    private hasDeferredReuse;
    private reuseQuarantineBlocked;
    private appendAuthorizedReuseQuarantine;
    private supersededAuditReason;
    private clearPendingAuditQuarantine;
    private clearAuditObservationHold;
    private hasAuditObservationHold;
    private rememberAuditQuarantine;
    private recordAuditCheckpointChange;
    private reuseRetryCheckpointReadable;
    private readReuseRetryCheckpoint;
    private restoreReuseRetries;
    private updateReuseRetryCheckpoint;
    private forwardReuseResultReview;
    private feedbackNodeId;
    private asRequestClient;
    private handleProxyRoute;
    private searchAssets;
    private searchRemoteAssets;
    private cacheRemoteAssetSearch;
    /** A stored draft goes to the Hub's trial as Gene + a no-claim Capsule; its own trace never leaves this node. */
    private submitDraftCandidate;
    private draftCandidateRefusal;
    private publishAssetSubmitSynchronously;
    private createSynchronousAssetSubmitEnvelope;
    private composeRecipeAfterAcceptedSubmit;
    /**
     * 记住本节点已发布的 Gene：之后单独发布引用它的 Capsule 时，parent 有本机发布事实可查。
     * 只在 Hub 接受发布后登记；本机记账失败不得让已接受的发布变成失败。
     */
    private recordPublishedParents;
    /**
     * 记下本节点正在为这些 Gene 提交发布。
     * 单独发布的 Gene 从来不需要 binding，也就不会在 ledger 里登记任何 parent 事实；
     * 没有这条事实，之后单独发布引用它的 Capsule 必然被 publish_binding_missing 拒绝。
     */
    private recordPublishingParents;
    /**
     * parent 发布终态失败：这份 parent 不再授权单独发布的 Capsule。
     * 可重试的失败不算终态，发布仍会继续。
     */
    private recordFailedParents;
    private submitEnvelopeAssets;
    private currentHubMode;
    private handleHubModeBoundOutbound;
    private publishSynchronousBundle;
    private waitForSynchronousAssetSubmit;
    private executeSynchronousAssetSubmit;
    private handleSynchronousProxyOutbound;
    private readSynchronousAssetSubmitOutcome;
    private cacheSynchronousAssetSubmitSuccess;
    private cacheSynchronousAssetSubmitTerminal;
    private writeSynchronousAssetSubmitOutcome;
    private handleAtpRoute;
    private writeAtpJson;
}