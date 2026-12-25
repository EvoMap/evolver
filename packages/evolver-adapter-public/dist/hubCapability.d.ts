import { reference, type hub } from '@evomap/evolver-core';
import { type FetchLike, type HubDeadlineScheduler } from './hubFetch.js';
import { type AntiAbuseTelemetryOptions } from './antiAbuseTelemetry.js';
export declare const INBOUND_LIMIT = 100;
export declare const OUTBOUND_MAX_BATCH = 50;
export declare const OUTBOUND_MAX_BODY_BYTES: number;
export declare const PUBLIC_PROTOCOL_VERSION = "gep-a2a/1.0.0";
export declare const PUBLIC_HUB_CAPABILITIES: hub.HubCapabilityName[];
export declare const USED_ASSET_IDS_MAX = 50;
export declare const USED_ASSET_ID_MAX_LEN = 200;
export declare const LEARNING_ASSET_IDS_MAX = 50;
export declare const LEARNING_ASSET_ID_MAX_LEN = 128;
/**
 * An outcome the agent reports back to the hub's memory graph after a cycle.
 * `usedAssetIds` is the fetch->outcome attribution claim: which hub assets the
 * agent actually APPLIED while producing this outcome. The hub treats the list
 * as a claim, never a fact — each id is cross-verified server-side against its
 * own fetch ledger (the asset must really have been fetched by this node,
 * cross-owner, before the outcome). Without this claim the hub cannot attribute
 * outcomes to assets at all, so reuse never credits the publisher.
 */
export interface OutcomeReport {
    signals: readonly string[];
    status: 'success' | 'failed';
    geneId?: string;
    score?: number;
    summary?: string;
    usedAssetIds?: readonly string[];
}
/** Remote failures return recorded:false; a local credential-binding refusal throws before the report POST. */
export interface OutcomeReceipt {
    recorded: boolean;
    reason?: string;
}
export type MemoryGraphEventKind = 'attempt' | 'validation' | 'skill_emit' | 'outcome' | 'mutation_draft' | 'solidify';
export interface MemoryGraphEventReport {
    kind: MemoryGraphEventKind;
    event: Record<string, unknown>;
}
/** recordMemoryEvent never throws: failures come back as `recorded:false` + reason. */
export interface MemoryGraphEventReceipt {
    recorded: boolean;
    reason?: string;
}
export type AccountAssetScope = 'purchased' | 'published';
export type AccountAssetTypeFilter = 'Gene' | 'Capsule';
export type AccountAssetStatusFilter = 'draft' | 'promoted' | 'all';
export interface AccountAssetListOptions {
    scope: AccountAssetScope;
    type?: AccountAssetTypeFilter;
    status?: AccountAssetStatusFilter;
    limit?: number;
    cursor?: string;
}
export interface AccountAssetListResult {
    assets: hub.AssetRecord[];
    count?: number;
    hasMore: boolean;
    nextCursor?: string;
}
export declare class MalformedAccountAssetPageError extends Error {
    constructor();
}
/** 完整 GEP-A2A 信封(实测 dev: publish/fetch/validate 等协议消息端点必须全信封, 非仅 protocol+message_type). */
export declare function gepEnvelope(messageType: string, payload: unknown, options?: {
    messageId?: string;
}): Record<string, unknown>;
export interface MalformedPublishReceiptEvent {
    httpStatus: number;
    occurredAt: number;
}
export interface PublicHubOptions {
    baseUrl: string;
    auth: hub.AuthProvider;
    fetchFn: FetchLike;
    senderId: () => string | undefined;
    authTimeoutMs?: number;
    deadlineScheduler?: HubDeadlineScheduler;
    /** task.subscribe 轮询节奏(默认 10s). */
    subscribePollMs?: number;
    /** Public Hub anti-abuse heartbeat metadata. Defaults to env-controlled heartbeat mode. */
    antiAbuse?: AntiAbuseTelemetryOptions;
    /** The host agents and plugins this node served lately, for hello and heartbeat. */
    clients?: () => readonly hub.SeenClient[];
    /** The client a one-shot process acts for when no Proxy request scope names one. */
    processClient?: hub.ClientIdentity;
    /** Optional env snapshot forwarded to HubFetch (for loaded env files such as phub-active.env). */
    env?: Record<string, string | undefined>;
    /** Best-effort notification for malformed 2xx publish responses; receives no Hub body or credential data. */
    onMalformedPublishReceipt?: (event: MalformedPublishReceiptEvent) => void;
}
export interface PublicHelloResult {
    ok: boolean;
    authError?: boolean;
    nodeId?: string;
    claimCode?: string;
    claimUrl?: string;
    nodeSecretVersion?: number;
    rateLimitUntilMs?: number;
    error?: string;
    details?: unknown;
    retryAfterMs?: number;
    status?: string;
    httpStatus?: number;
    secretDiverged?: boolean;
}
export interface PublicHelloOptions {
    rotate: boolean;
    evolverVersion?: string;
    /** Keep trust probes from adopting or clearing local credential state. */
    preserveCredentials?: boolean;
}
export interface PublicHeartbeatOptions {
    evolverVersion?: string;
    lastUpdate?: PublicLastUpdatePayload;
}
export interface PublicLastUpdatePayload {
    to_version: string;
    status: string;
    finished_at: number;
    from_version?: string;
    directive_id?: string;
    error?: string;
}
export interface PublicForceUpdateDirective {
    required_version?: string;
    manifest?: unknown;
    reason?: string;
    release_url?: string;
    update_channels?: readonly string[];
    directive_id?: string;
    deadline_ms?: number;
    stagger_window_ms?: number;
}
export interface PublicHeartbeatResult {
    ok: boolean;
    authError?: boolean;
    error?: string;
    details?: unknown;
    retryAfterMs?: number;
    status?: string;
    httpStatus?: number;
    lastUpdateAck?: {
        ok?: boolean;
        reason?: string;
    };
    forceUpdate?: PublicForceUpdateDirective;
    capabilityGaps?: readonly string[];
}
export declare function isHubDryRunEnabled(env?: Record<string, string | undefined>): boolean;
export declare function outboundMaxBodyBytes(env?: Record<string, string | undefined>): number;
/**
 * 公版 hub 的 HubCapability 实现(M6-6). 打 /a2a/{publish,fetch,mailbox/*,events/poll}.
 * 唯一懂公版 wire shape 的地方; 经 wireMap 规约成 core 类型. 真链路冒烟在 M6-7(dev.evomap.ai).
 */
export declare class PublicHubCapability implements hub.HubCapability {
    private readonly opts;
    readonly referenceScope: reference.ReferenceSessionScope;
    private readonly http;
    private malformedPublish2xxCount;
    private lastMalformedPublish2xxAt;
    private lastMalformedPublish2xxStatus;
    readonly auth: hub.AuthProvider;
    readonly triggerFeedback: hub.TriggerFeedbackCapability;
    readonly bounties: hub.BountyCapability;
    readonly recipes: hub.RecipeCapability;
    constructor(opts: PublicHubOptions);
    private evolverVersionForWire;
    private clientsForWire;
    private withRequestClient;
    private envFingerprintForWire;
    private postHelloEnvelope;
    hello(opts: PublicHelloOptions): Promise<PublicHelloResult>;
    heartbeat(opts?: PublicHeartbeatOptions): Promise<PublicHeartbeatResult>;
    private heartbeatMeta;
    publish(bundle: hub.AssetRecord[], options?: hub.PublishOptions): Promise<hub.PublishReceipt>;
    publishDiagnostics(): hub.PublishReceiptDiagnostics;
    private recordMalformedPublishReceipt;
    readonly references: reference.ReferenceCapability;
    fetch(query: hub.HubQuery, options?: hub.HubRequestOptions): Promise<hub.AssetRecord[]>;
    fetchPage(query: hub.HubQuery, options?: hub.HubRequestOptions): Promise<hub.FetchPage>;
    /**
     * Fetch one asset AND say why, when the answer is not an asset. `fetchAssetById` collapses every outcome to
     * `null`, so a caller could not tell "the hub does not have this" from "the hub delivered something the
     * client refuses" — and the CLI reported both as `not_found` on assets that demonstrably exist (#964).
     */
    fetchAssetDeliveryById(assetId: string, options?: hub.FetchAssetByIdOptions): Promise<hub.AssetDeliveryOutcome>;
    fetchAssetById(assetId: string, options?: hub.FetchAssetByIdOptions): Promise<hub.AssetRecord | null>;
    /**
     * #69: search != fetch. Free-text is the hub's vector endpoint (GET /a2a/assets/semantic-search?q=);
     * signal/id queries use the Hub's free search-only phase on /a2a/fetch. /a2a/fetch does NOT do semantic,
     * so text must not go there and paid/full fetch must remain an explicit follow-up.
     */
    search(query: hub.HubQuery): Promise<hub.AssetRecord[]>;
    searchPage(query: hub.HubQuery): Promise<hub.AssetSearchPage>;
    agentDirectory: hub.AgentDirectoryCapability;
    listAccountAssets(opts: AccountAssetListOptions): Promise<AccountAssetListResult>;
    /**
     * Report a cycle outcome to the hub's memory graph (POST /a2a/memory/record).
     * Unlike the protocol-message endpoints (publish/fetch), memory/record takes a
     * FLAT body — no GEP envelope. Reporting is observability for the network's
     * attribution loop, never a dependency of the cycle itself.
     * Remote auth/4xx/5xx/network failures degrade to `recorded:false`.
     * Credential-binding and authentication preflight refusals are rethrown so the
     * durable caller can prove no report POST began.
     * Costs hub credits per the hub's memory pricing (caller gates on enablement).
     */
    recordOutcome(report: OutcomeReport): Promise<OutcomeReceipt>;
    recordMemoryEvent(report: MemoryGraphEventReport): Promise<MemoryGraphEventReceipt>;
    /**
     * Remote auth, HTTP and transport failures return recorded:false. Exact
     * credential-binding and authentication preflight errors are rethrown so a
     * durable caller can prove that no reuse-result POST began.
     */
    recordReuseResult(report: hub.ReuseResultReport): Promise<hub.ReuseResultReceipt>;
    /** Credential binding and authentication preflight errors are rethrown, as for reuse results; a Hub refusal is terminal. */
    recordTrialControl(report: hub.TrialControlReport): Promise<hub.TrialControlReceipt>;
    submitAssetReview(assetId: string, review: {
        sender_id?: string;
        rating: number;
        content: string;
    }): Promise<hub.ReviewSubmissionResult>;
    listLearningAssets(options?: hub.LearningAssetListOptions): Promise<hub.LearningAssetListResult>;
    recordLearningAssetUsage(report: hub.LearningAssetUsageReport): Promise<hub.LearningAssetUsageReceipt>;
    /**
     * Pre-publish dry-run (POST /a2a/validate). The hub runs the same hub-side quality +
     * content-safety gate as publish but stores nothing and charges no credits. This adapter is
     * the raw HubCapability; proxy-facing callers sanitize/leak-check before invoking it so the
     * public tool matches publish's local egress guard. Like publish, the payload is the
     * {assets:[…]} bundle wrapped in a FULL GEP-A2A envelope — /a2a/validate is a strict protocol endpoint
     * (validateProtocol(["validate","publish"])) and 400s on a bare body. A dry-run is never
     * a dependency of the cycle, so this NEVER throws: quality reject (400) / content-safety
     * reject (422) / 5xx / network all degrade to { valid:false, reason }.
     */
    validate(bundle: hub.AssetRecord[]): Promise<hub.ValidateReceipt>;
    createRecipe(request: hub.RecipeCreateRequest): Promise<hub.RecipeReceipt>;
    publishRecipe(recipeId: string, options?: hub.RecipePublishOptions): Promise<hub.RecipeReceipt>;
    getRecipe(recipeId: string): Promise<hub.RecipeFetchReceipt>;
    searchRecipes(request?: hub.RecipeSearchRequest, options?: hub.HubRequestOptions): Promise<hub.RecipeSearchReceipt>;
    listRecipes(request?: hub.RecipeSearchRequest, options?: hub.HubRequestOptions): Promise<hub.RecipeSearchReceipt>;
    expressRecipe(recipeId: string, request?: hub.RecipeExpressRequest): Promise<hub.RecipeExpressionReceipt>;
    task: {
        claim: (taskId: string) => Promise<{
            claimId: string;
        }>;
        complete: (claimId: string, _result: unknown, context?: hub.TaskCompleteContext) => Promise<{
            status: "completed";
        }>;
        subscribe: (filter: unknown) => AsyncIterable<hub.TaskEvent>;
    };
    questions: {
        submit: (questions: readonly hub.HubQuestion[]) => Promise<hub.QuestionSubmitReceipt[]>;
    };
    private submitQuestions;
    private subscribeTasks;
    mailbox: {
        poll: () => Promise<hub.MailboxPollResult>;
        ack: (eventId: string) => Promise<void>;
        push: (event: hub.AgentEvent) => Promise<void>;
        pushMany: (events: readonly hub.AgentEvent[]) => Promise<hub.MailboxPushManyResult>;
        status: () => Promise<{
            pending: number;
        }>;
    };
    capabilities(): Promise<hub.HubManifest>;
}
/** Public Hub contract is narrower than local storage; reject, never silently truncate. */
export declare function normalizePublicReferenceQuery(query: reference.ReferenceQuery): reference.ReferenceQuery;