import type { WorkspaceRecovery } from '../exec/workspaceRecovery.js';
import type { Ingestor } from '../events/ingest.js';
import type { ProblemPattern } from '../schema/problem.js';
import type { GepCategory, Mutation, Capsule, EvolutionEvent } from '../wire/index.js';
import type { AssetStoreProvider } from '../assetstore/provider.js';
import type { StrategyPoint } from '../strategy/strategyPoint.js';
import { type CycleStage } from '../cycle/stateMachine.js';
import { type GeneDecision, type SelectionInput, type GeneCandidateInput, type RecipeCandidateInput, type SelectedRecipeDecision, type AntiWarning, type SelectionGuardMode } from './geneSelection.js';
import { type EnvFingerprint } from '../bootstrap/envFingerprint.js';
import type { PersonalityStore } from '../personality/store.js';
import { type FailureEvidenceIdentityInput, type ResolutionStatus } from './solidify.js';
import type { ProofOfWork } from '../schema/proofOfWork.js';
import type { ExecutionTerminalDisposition, FrozenExecutionBinding, ImmutableExecutionProvenance } from '../exec/executionBinding.js';
import { type ClassifyRecentEvent } from './cycleFailureClassifier.js';
import type { MemoryGraphGeneEvidence } from './memoryGraph.js';
import { type SelectionPolicy } from './ucb1.js';
export interface TriggerEval {
    trigger: boolean;
    reasons: string[];
    valueScore: number;
}
export type ExecutionFailureKind = 'spawn_failed' | 'timeout' | 'cancelled' | 'permission_denied' | 'non_zero_exit' | 'invalid_output' | 'runtime_error';
export interface ExecutionResult {
    /** Host-only retained workspace recovery; never persisted as learning evidence. */
    workspaceRecovery?: WorkspaceRecovery;
    outcome: {
        status: 'success' | 'failed';
        score: number;
        reason?: string;
    };
    /** The execution bridge called the agent, regardless of whether a Gene strategy was included. */
    agentInvoked?: true;
    /** Bridge observation: the selected, resolved Gene strategy was included when the agent was invoked.
     * This does not prove the agent followed it or that an independent verifier accepted the work. */
    selectedGeneInvocation?: {
        geneId: string;
        assetId: string;
    };
    /** Host cleanup failed after execution; retain invocation facts without treating the run as learning evidence. */
    postExecutionCleanupFailed?: true;
    bindingCorrelation?: {
        bindingDigest: `sha256:${string}`;
        runId: string;
    };
    executionTerminal?: {
        status: 'success' | 'failed';
        disposition: ExecutionTerminalDisposition;
    };
    provenance?: ImmutableExecutionProvenance;
    hubLifecycle?: {
        state: 'not_submitted';
    };
    nativeSessionId?: string;
    proofOfWork?: ProofOfWork;
    strongEvidence?: boolean;
    /** Method supplied to the runner, not proof that its prose steps were executed. */
    plannedStrategy?: readonly string[];
    /** Optional logical failure identity supplied by the runner; absent keeps the failure as legacy advisory evidence. */
    failureIdentity?: FailureEvidenceIdentityInput;
    /** Structured runner failure metadata. Safe to persist; unlike sessionLog it contains no transcript text. */
    failureKind?: ExecutionFailureKind;
    exitCode?: number | null;
    /**
     * The agent run's transcript (stdout, plus stderr when present), attached by the execution layer on a FAILED
     * outcome. It is the host-side context classifyCycleFailure needs to reach the host_no_transcript /
     * host_provider_error buckets on the PRODUCTION path (#279): an empty transcript means the host gave evolver
     * nothing to evolve from; a provider-error string (429 / quota / context-length) means the host's LLM call
     * failed, not the gene. Consumed only for failure triage and NEVER persisted to event payloads; the engine
     * writes only the derived failure_class, so it adds no root_events bloat and leaks no transcript content.
     */
    sessionLog?: string;
}
/** Execution returned evidence, but a later host cleanup failure prevents solidification. */
export declare class ExecutionAttemptError extends Error {
    readonly execution: ExecutionResult;
    constructor(cause: unknown, execution: ExecutionResult);
}
export interface SolidifyPermitContext {
    cycleId: string;
    bindingDigest?: `sha256:${string}`;
    runId?: string;
    executionTerminal?: ExecutionResult['executionTerminal'];
    provenance?: ImmutableExecutionProvenance;
    geneId: string;
    signals: readonly string[];
    mutation: Mutation;
    decision: GeneDecision;
    outcome: ExecutionResult['outcome'];
    proofOfWork?: ProofOfWork;
    strongEvidence?: boolean;
}
export type SolidifyPermitDecision = {
    ok: true;
    reason?: string;
} | {
    ok: false;
    reason: string;
    detail?: string;
};
export type SolidifyPermitGate = (ctx: SolidifyPermitContext) => Promise<SolidifyPermitDecision> | SolidifyPermitDecision;
export interface CycleEngineDeps {
    ingestor: Ingestor;
    selection: StrategyPoint<SelectionInput, GeneDecision>;
    store: AssetStoreProvider;
    now: () => number;
    /** Injected randomness for exploration drift (deterministic tests). Defaults to Math.random inside selection. */
    rng?: () => number;
    /** Injected environment fingerprint (deterministic tests). Defaults to capturing the real runtime env. */
    envFingerprint?: () => EnvFingerprint;
    /** Latest external capability gaps. Composition owns persistence/wire details; core reads one bounded snapshot. */
    capabilityGaps?: () => readonly string[];
    /** 触发评估(常注入 TriggerEngine.evaluate 的包装; 缺省=直接触发). */
    trigger?: (p: ProblemPattern, now: number) => Promise<TriggerEval> | TriggerEval;
    /** 可进化人格(可选). 注入后, 每轮:
     *   - 轮首: (平台期?先 applyForcePivot→personality.pivoted) → applySelectForRun 自然选择+触发变异
     *     (personality.mutated), 落盘, 选出的状态喂 personality.selected + 人格风险闸(personality.risk_gated),
     *     并被 exec bridge 读回注入 prompt(用途①).
     *   - 轮尾(拿到 outcome 后): applyStatsUpdate 把本轮 outcome/score 回写到当轮所用人格桶
     *     (personality.stats_updated); v1 语义: 只动 stats/history, 不挪 current.
     *  缺省 ⇒ 完全不改现有行为(逐字向后兼容). 人格只调"风格/风险", 不改"选哪个 gene / 做什么"——
     *  与 valueModel/gene 选择共存而非互斥. */
    personality?: PersonalityStore;
}
export interface CycleInput {
    cycleId: string;
    problem: ProblemPattern;
    signals: readonly string[];
    /** Curriculum targets already prepared before candidate assembly. Omit for direct runCycle callers. */
    curriculumSignals?: readonly string[];
    category: GepCategory;
    /** Optional explicit strategy preset name; when set, it wins over history-derived meta-signal auto-detection. */
    strategyName?: string;
    candidates: readonly GeneCandidateInput[];
    /** Trust-filtered library corpus captured before relevance admission for stable semantic IDF. */
    semanticCorpus?: readonly GeneCandidateInput[];
    /** Emergency rollback: use the pre-IDF semantic scorer for this cycle. */
    disableSemanticIdf?: boolean;
    /** Experimental plateau selection policy. Default preserves engine-health + legacy random drift. */
    selectionPolicy?: SelectionPolicy;
    /** Versioned relevance-guard rollout. Omit for legacy direct-call behavior. */
    selectionGuard?: SelectionGuardMode;
    selectionFloor?: number;
    /**
     * Explicit GEP/runtime-selected gene. Forwarded after candidate assembly and local hard filters, so it cannot
     * bypass trust/review/ban; selection still rejects an env-suppressed candidate.
     */
    forcedGeneId?: string;
    /** Reject a task-supplied strategy if any hard gate prevents selecting its exact asset. */
    requiredStrategyAssetId?: string;
    target: string;
    expectedEffect: string;
    summary: string;
    confidence: number;
    execute: (mutation: Mutation, decision: GeneDecision) => Promise<ExecutionResult> | ExecutionResult;
    /** Immutable external execution binding; omitted for legacy local cycles. */
    executionBinding?: FrozenExecutionBinding;
    /** Optional adapter/runtime permit gate. Runs after execute succeeds and before solidify writes assets. */
    solidifyPermit?: SolidifyPermitGate;
    /**
     * Distilled-gene fallback pool (ported from v1 #97): broadly-applicable distilled genes that do NOT match the
     * live signals, assembled (trust/review/ban-filtered) upstream. Forwarded to selection, which uses one only as a
     * last resort when normal selection has no reusable positive choice — reusing a known distilled strategy instead of a blind innovate.
     */
    distilledFallback?: readonly GeneCandidateInput[];
    /** Advisory-only AntiGene warnings matched upstream for this cycle's base signals. */
    antiWarnings?: readonly AntiWarning[];
    /** Bounded structured outcome evidence for explainability and prompt enrichment. */
    memoryEvidence?: readonly MemoryGraphGeneEvidence[];
    /** Optional candidate Recipes (ordered multi-Gene/Capsule DNA sequences) for compound-signal matching. */
    recipes?: readonly RecipeCandidateInput[];
    /**
     * Optional triage context for the cycle.failed event (PORT v1 #279 issue-reporter half). When the caller can
     * supply a session transcript or a list of recent failed cycles, classifyCycleFailure runs and the resulting
     * `failure_class` is written onto cycle.failed payloads. Inert handling (V2 #216) is untouched — this is purely
     * additive metadata. When absent, host transcript classification stays off; V2-local no-blast classification may
     * still run from the current failed gene + capsule blast radius.
     *
     * This is the EXTERNAL/test injection path. The PRODUCTION host transcript no longer comes through here: the
     * execution layer (claudeBridge) attaches the agent transcript to ExecutionResult.sessionLog on a failed
     * outcome, and the failed-write site feeds THAT into classifyCycleFailure (#279 wiring). So host_no_transcript /
     * host_provider_error now fire on the real autonomous path. failureContext remains for callers that supply a
     * transcript or recentFailedEvents out-of-band (and for tests). local_gene_no_blast runs in production from the
     * current gene + capsule blast radius and needs neither.
     */
    failureContext?: {
        sessionLog?: string;
        recentFailedEvents?: readonly ClassifyRecentEvent[];
    };
}
export interface CycleResult {
    cycleId: string;
    bindingDigest?: `sha256:${string}`;
    runId?: string;
    terminalDisposition?: ExecutionTerminalDisposition;
    execution?: ExecutionResult;
    triggered: boolean;
    finalStage: CycleStage;
    /** Real CycleEngine returns this on every path; optional keeps injected legacy engines source-compatible. */
    producedValue?: boolean;
    decision?: GeneDecision;
    selectedRecipe?: SelectedRecipeDecision;
    mutation?: Mutation;
    capsule?: Capsule;
    event?: EvolutionEvent;
    resolutionStatus?: ResolutionStatus;
    failureKind?: ExecutionFailureKind;
    exitCode?: number | null;
    reasons: string[];
}
/**
 * cycle engine(M4A-1d): signals → trigger → 选 gene → mutation → 执行 → solidify → Capsule + EvolutionEvent.
 * 每阶段 emit root_events 并校验状态机迁移; 写入序列守硬化 A4(capsule asset_id 先 → 填 capsule_id → event asset_id).
 */
export declare class CycleEngine {
    private readonly deps;
    constructor(deps: CycleEngineDeps);
    /**
     * Add V1-compatible curriculum targets from V2's replayable event history. Public so the orchestrator can run
     * it before candidate assembly; runCycle calls it again for direct callers. Set merging makes that idempotent.
     */
    prepareCurriculumSignals(signals: readonly string[]): {
        signals: string[];
        curriculumSignals: string[];
    };
    runCycle(input: CycleInput): Promise<CycleResult>;
}