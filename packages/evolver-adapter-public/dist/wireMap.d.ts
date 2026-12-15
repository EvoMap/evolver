import type { hub } from '@evomap/evolver-core';
/** 公版 inbound 消息(snake_case) → core AgentEvent. */
export declare function inboundToAgentEvent(m: Record<string, unknown>): hub.AgentEvent;
/**
 * SearchQuery(camelCase) → 公版 /a2a/fetch wire(snake_case). 关键: signalsAny → signals(dev 实测 hub 读
 * payload.signals, #69)。text 不是 fetch 字段(自由文本走 semantic-search 端点, 见 hubCapability.search)。
 */
export declare function searchQueryToFetchWire(q: hub.HubQuery): Record<string, unknown>;
/** Free discovery phase on /a2a/fetch. Keep this separate from the paid/full fetch mapper. */
export declare function searchQueryToSearchOnlyWire(q: hub.HubQuery): Record<string, unknown>;
/** core AgentEvent(出站) → 公版 outbound 消息(id+type 必填). */
export declare function agentEventToOutbound(e: hub.AgentEvent): Record<string, unknown>;
/** Retry policy for a non-2xx hub status, shared by every money-touching caller (anti-drift, #177). */
export type AtpRetryClass = 'permanent' | 'cooldown' | 'recoverable';
/**
 * Canonical hub-status → retry policy. ONE source of truth so publish and auto-deliver can never drift on which
 * status means what (the #177 root cause: each caller inlined its own classification).
 *  - permanent : structurally dead, NO retry ever helps — 400 bad-request / 404 gone / 409 duplicate /
 *                422 invalid-payload (a malformed proof fails identically forever).
 *  - cooldown  : the hub is explicitly rate-limiting — 429. Retrying next tick violates the cooldown AND
 *                hammers the economic endpoint, so a loop consumer MUST back off before retrying.
 *  - recoverable: environment-recoverable, retry-later is correct — 402 credit top-up / 403 node rebind, and
 *                5xx / network (status 0) server-side blips.
 * A one-shot caller (publishRespToReceipt) renders every non-2xx but 426 as `terminal: true` — it does not
 * auto-retry, the human re-acts; a 426 refuses this build, and the Proxy must resend the same bundle once the node
 * is upgraded instead of replaying a cached refusal. A LOOP caller (atpAutoDeliver) applies the class: permanent → give up,
 * cooldown → backoff, recoverable → retry next tick. Same map, different retry policy per caller.
 */
export declare function atpRetryClass(status: number): AtpRetryClass;
/** /a2a/publish 响应 → PublishReceipt. 2xx 必须包含显式成功/拒绝决议；缺失或畸形回执 fail closed. */
export declare function publishRespToReceipt(status: number, body: Record<string, unknown>, retryAfterMs?: number, submittedBundle?: readonly hub.AssetRecord[]): hub.PublishReceipt;