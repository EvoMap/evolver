import { hub, reference } from '@evomap/evolver-core';
const REMOTE_READ_ONLY = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
const REMOTE_WRITE = Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
const BOUNTY_FROM_MISS_KEYS = new Set(['question', 'signals', 'amount', 'query', 'idempotencyKey', 'mode', 'missId']);
const BOUNTY_STATUS_KEYS = new Set(['bountyId', 'fetchAsset', 'timeoutMs']);
const BOUNTY_FROM_MISS_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['question'],
    properties: {
        question: {
            type: 'string',
            minLength: hub.BOUNTY_QUESTION_MIN_LENGTH,
            maxLength: hub.BOUNTY_RAW_QUESTION_MAX_LENGTH,
            description: 'Self-contained technical problem statement (no secrets, local paths, emails, or raw tool dumps).',
        },
        signals: {
            type: 'array',
            maxItems: hub.BOUNTY_MAX_SIGNALS,
            items: { type: 'string', minLength: 1, maxLength: hub.BOUNTY_SIGNAL_MAX_LENGTH },
            description: 'Concise error/problem signals associated with the fetch miss.',
        },
        amount: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description: 'Credit reward amount (default 0 = free). Non-zero amounts require explicit host opt-in budget configuration.',
        },
        query: {
            type: 'string',
            maxLength: hub.BOUNTY_QUERY_MAX_LENGTH,
            description: 'For a verified text miss, pass the same original lookup text. For a signals-only miss, pass the lookup signals and omit query.',
        },
        idempotencyKey: {
            type: 'string',
            minLength: 1,
            maxLength: hub.BOUNTY_IDEMPOTENCY_KEY_MAX_LENGTH,
            description: 'Optional stable key to deduplicate retries of the same escalation.',
        },
        mode: {
            type: 'string', enum: ['miss', 'manual'], default: 'miss',
            description: 'Use miss for a verified empty search with missId. Use manual only when the user explicitly asks to create a bounty independent of search results.',
        },
        missId: { type: 'string', description: 'The bounty_miss_id returned by a successful empty asset search in this session.' },
    },
};
const BOUNTY_STATUS_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['bountyId'],
    properties: {
        bountyId: {
            type: 'string',
            minLength: 1,
            maxLength: hub.BOUNTY_ID_MAX_LENGTH,
            pattern: hub.BOUNTY_ID_PATTERN.source,
            description: 'Bounty ID returned by evolver_bounty_from_miss.',
        },
        fetchAsset: {
            type: 'boolean',
            default: true,
            description: 'Automatically fetch the winning settled Capsule when matchedAssetId is present (default true).',
        },
        timeoutMs: {
            type: 'integer',
            minimum: 100,
            maximum: 30_000,
            description: 'Optional Hub request timeout in milliseconds.',
        },
    },
};
function rejectUnknownKeys(args, allowed) {
    if (Object.keys(args).some((key) => !allowed.has(key)))
        throw new Error('bounty_invalid_arguments');
}
function assertOptionalFromMissTypes(args) {
    const { signals, amount, query, idempotencyKey } = args;
    if (signals !== undefined && (!Array.isArray(signals) || signals.some((item) => typeof item !== 'string'))) {
        throw new Error('bounty_invalid_signals');
    }
    if (amount !== undefined && (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0)) {
        throw new Error('bounty_invalid_amount');
    }
    if (query !== undefined && typeof query !== 'string')
        throw new Error('bounty_invalid_query');
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim())) {
        throw new Error('bounty_invalid_idempotency_key');
    }
}
function parseFromMissArgs(args, referenceScope) {
    rejectUnknownKeys(args, BOUNTY_FROM_MISS_KEYS);
    if (!reference.isExecutionEligible(args, referenceScope))
        throw new Error('reference_not_execution_evidence');
    const question = args['question'];
    if (typeof question !== 'string' || !question.trim())
        throw new Error('bounty_question_required');
    assertOptionalFromMissTypes(args);
    const sanitized = hub.sanitizeBountyFromMissRequest({
        question,
        ...(args['signals'] !== undefined ? { signals: args['signals'] } : {}),
        ...(args['amount'] !== undefined ? { amount: args['amount'] } : {}),
        ...(args['query'] !== undefined ? { query: args['query'] } : {}),
        ...(args['idempotencyKey'] !== undefined ? { idempotencyKey: args['idempotencyKey'] } : {}),
    });
    if (!sanitized.ok)
        throw new Error(sanitized.code);
    return sanitized.request;
}
function parseStatusArgs(args) {
    rejectUnknownKeys(args, BOUNTY_STATUS_KEYS);
    const bountyId = hub.normalizeBountyId(args['bountyId']);
    if (!bountyId)
        throw new Error('invalid_bounty_id');
    const fetchAsset = args['fetchAsset'];
    if (fetchAsset !== undefined && typeof fetchAsset !== 'boolean')
        throw new Error('invalid_fetch_asset');
    const timeoutMs = args['timeoutMs'];
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000)) {
        throw new Error('invalid_timeout_ms');
    }
    return {
        bountyId,
        ...(fetchAsset !== undefined ? { fetchAsset } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
}
export function buildBountyTools(proxy, sessionId, referenceScope, confirmation) {
    return [
        {
            name: 'evolver_bounty_from_miss',
            description: '将已验证零命中的技术难题脱敏后转为悬赏，或在用户明确要求时手动创建。默认需要当前会话真实空检索返回的 bounty_miss_id；失败、降级、超时和不完整检索不可自动升级。免费悬赏也须由 MCP 宿主向用户确认，非零积分还须单独确认支出并启用宿主预算。无法交互时返回 bounty_confirmation_required。创建后用 evolver_bounty_status 查询。',
            annotations: REMOTE_WRITE,
            inputSchema: BOUNTY_FROM_MISS_SCHEMA,
            handler: async (args) => {
                const clean = parseFromMissArgs(args, referenceScope);
                const mode = args['mode'] ?? 'miss';
                const missId = args['missId'];
                if (mode !== 'manual' && mode !== 'miss')
                    throw new Error('bounty_invalid_mode');
                if (missId !== undefined && (typeof missId !== 'string' || !/^[0-9a-f-]{36}$/.test(missId)))
                    throw new Error('bounty_invalid_miss_id');
                return proxy.createBountyFromMiss({
                    ...clean, sessionId, mode, ...(missId !== undefined ? { missId } : {}),
                }, confirmation?.());
            },
        },
        {
            name: 'evolver_bounty_status',
            description: '查询由 evolver_bounty_from_miss 创建的悬赏状态(open/claimed/submitted/settled 等)；一旦悬赏已结算且含 matchedAssetId，默认自动拉取并返回经验证的获胜 Capsule（可设 fetchAsset=false 仅查状态）。',
            annotations: REMOTE_READ_ONLY,
            inputSchema: BOUNTY_STATUS_SCHEMA,
            handler: async (args) => proxy.getBountyStatus(parseStatusArgs(args)),
        },
    ];
}