import type { AssetStoreProvider } from '../assetstore/provider.js';
import { type ProvenanceStore } from '../assetstore/provenance.js';
import type { ReviewLedger } from '../assetstore/reviewLedger.js';
import type { GeneCandidateInput, SelectionGuardMode } from '../algo/geneSelection.js';
import { type CycleEngine, type ExecutionFailureKind, type ExecutionResult, type SolidifyPermitGate } from '../algo/cycleEngine.js';
import { type AutonomousSafety } from './autonomousCycle.js';
import { type GitRunner, type GitPatchWriter, type ValidateHook } from './claudeBridge.js';
import type { AgentRunner } from './runnerRegistry.js';
import type { ExecContextReceipt } from './contextResolver.js';
import { type OpenPrLister } from './openPrRegistry.js';
import type { ReuseOutcomeSummary, ReuseOutcomeEvent } from '../ops/reuseOutcomes.js';
import type { PersonalityStore } from '../personality/store.js';
import type { MemoryGraphProvider } from '../algo/memoryGraph.js';
import type { SelectionPolicy } from '../algo/ucb1.js';
import { type LearningPacketSink, type TraceSink } from '../trace/learningTrace.js';
import type { TraceReadOptions } from '../trace/trajectoryExport.js';
import { ExecutionBindingJournal, type BindingAuthorityChecks, type ExecutionBindingInput, type ExecutionTerminalDisposition } from './executionBinding.js';
export interface AutoExecTask {
    id: string;
    repo: string;
    target: string;
    expectedEffect: string;
    /** Explicit opt-in public context safe to send to the public Hub question generator. */
    publicQuestionContext?: string;
    signals: readonly string[];
    /** Optional learned strategy to seed as a local (trusted) gene for this task. */
    strategy?: readonly string[];
    /** Optional explicit gene id/asset id selected by GEP or the task source. */
    forcedGeneId?: string;
    /** Legacy/GEP aliases accepted at the autoexec boundary and normalized into forcedGeneId. */
    preferredGeneId?: string;
    selected_gene_id?: string;
    selectedGeneId?: string;
    /** Optional explicit strategy preset name for this task; wins over daemon default and meta-signal auto-detection. */
    strategyName?: string;
    validationCmds?: readonly string[];
    /** Set by the receiver: which filing of this queue id this task is (see AutoExecVerdict). */
    generation?: string;
    /** Frozen external execution binding; bound tasks never fall back to unbound execution. */
    execution_binding?: ExecutionBindingInput;
}
/**
 * An exact Gene was selected and the cycle's execution seam returned a result. This is an
 * observed selection/execution binding, not proof that an agent followed the strategy or
 * that the task passed an independent verifier. The CLI adds durable attempt identity and
 * records the final local/Hub delivery separately.
 */
export interface AppliedUseOutcome {
    schemaVersion: 'applied-use.v1';
    assetId: string;
    geneId: string;
    cycleId: string;
    source: 'hub' | 'local' | 'migrated' | 'unknown';
    /** Exact reporting destination proven to have supplied this Gene; absent when origin is unknown or switched. */
    hubOriginDestinationId?: string;
    outcome: 'success' | 'failed' | 'inert' | 'inconclusive';
    /** null means the cycle did not establish whether the execution produced value. */
    producedValue: boolean | null;
    applicationBinding: 'selected_execution';
    verification: 'unverified';
    capsuleId?: string;
    eventId?: string;
    terminalDisposition?: ExecutionTerminalDisposition;
}
export interface AutoExecVerdict {
    taskId: string;
    status: 'refused' | 'skipped' | 'solidified' | 'failed' | 'innovated' | 'unsafe_to_replay';
    binding_digest?: `sha256:${string}`;
    run_id?: string;
    execution_terminal?: ExecutionResult['executionTerminal'];
    hub_lifecycle?: {
        state: 'not_submitted';
    };
    reason?: string;
    finalStage?: string;
    outcome?: {
        status: string;
        score: number;
    };
    /** The cycle's own production result; false distinguishes an inert solidification from success. */
    producedValue?: boolean;
    /** The bridge actually invoked an agent. Absence means pre-invocation or legacy unknown. */
    agentInvoked?: true;
    proofOfWork?: unknown;
    failureKind?: ExecutionFailureKind;
    exitCode?: number | null;
    usedAssetIds?: readonly string[];
    /** Conservative exact-asset use observation; absent when execution or content identity cannot be established. */
    appliedUse?: AppliedUseOutcome;
    /** Historical prompt input only; never the current task's result or validation evidence. */
    inputContext?: ExecContextReceipt;
    /** The capsule this cycle produced. A hub task is completed by handing this id back. */
    resultAssetId?: string;
    /**
     * Which filing of this queue id produced the verdict. A task id can be claimed, run and
     * claimed again; without this, a late result from the first run would be handed to the
     * second claim as if it were its own.
     */
    generation?: string;
}
/**
 * Reuse-before-solve seam (#110): given the task's signals, resolve hub candidates worth competing in the
 * selection pool. This is a pure FUNCTION SIGNATURE — core deliberately does NOT import the adapter's
 * `reuseBeforeSolve` (that would breach the core-can't-import-adapter boundary). The real implementation
 * (free hub search → pure score → paid fetch → cache) is injected at the composition layer that already owns
 * the hub capability (the CLI/daemon), mirroring how the exec bridge's `agent` seam is injected. The seam is
 * optional: when absent, no hub candidates flow and the cycle behaves exactly as today (and makes ZERO hub
 * calls). It must never throw — reuse is an optimization, so a hub failure degrades to solving fresh.
 */
export interface HubReuseContext {
    /** The cycle for this invocation — carried so the composition layer can emit a reuse event whose
     *  refs point at the SAME cycleId the cycle records (value-ledger audit anchor, #112). */
    cycleId: string;
    /** Queue identity is distinct from the invocation's unique cycle identity. */
    taskId?: string;
}
export type HubReuseSeam = (signals: readonly string[], ctx?: HubReuseContext) => Promise<readonly GeneCandidateInput[]>;
export interface AutoExecDeps {
    benchmark?: import('../assetstore/sourceQualification.js').BenchmarkContext;
    engine: CycleEngine;
    store: AssetStoreProvider;
    /**
     * Host-owned durable cycle identity, e.g. a material consumer's locked operation.
     * The host must prevent replay before invoking this kernel. Omit for a fresh UUID
     * on every ordinary task invocation. ASCII filename-safe identity, at most 128
     * characters; a bound task may only supply its existing canonical cycle identity.
     */
    cycleId?: string;
    /** CLI composition gate; direct library integrators retain the V1 contract. */
    assertPromptAdapter?: () => void;
    provenance?: ProvenanceStore;
    /** Optional review-state gate: withhold an unreviewed (auto-distilled) gene's strategy from the agent prompt. */
    review?: ReviewLedger;
    /**
     * Optional reuse-before-solve seam (#110): when set, it is called before the cycle to pull hub candidates
     * that compete in the SAME pool as local genes (trust-first — a trusted local gene wins on a geneId
     * collision). Omit to disable (zero hub calls, exactly today's behavior). Injected by the composition layer
     * that owns the hub capability so core stays hub-agnostic (the signature, not the adapter, lives here).
     */
    hubReuse?: HubReuseSeam;
    /** Bound Hub feedback destination supplied by the host; never inferred from a node id or source='hub'. */
    hubFeedbackDestinationId?: string;
    /** Build a validation hook for a task (e.g. run its validationCmds in the worktree). Deployment-specific. */
    validate?: (task: AutoExecTask) => ValidateHook;
    /** Optional adapter/runtime permit gate. Core owns only the seam; adapters own the verification policy. */
    solidifyPermit?: SolidifyPermitGate;
    /** Bound execution uses the existing root-event journal; composition supplies its authoritative external checks. */
    executionBinding?: {
        journal: ExecutionBindingJournal;
        authority: BindingAuthorityChecks;
        now?: () => number;
        maxRuntimeMs?: number;
        maxFiles?: number;
        maxLines?: number;
    };
    /**
     * Optional open-PR dedup: when set, before spawning an agent the task's signals are compared against open PR
     * titles/branches; a strong overlap yields a 'skipped' verdict so the daemon never re-implements work that is
     * already in flight. Opt-in — omit to disable. Wrap with makeCachedPrLister for a polling daemon.
     */
    prLister?: OpenPrLister;
    /** Min token-overlap for a PR to count as a duplicate (default 0.5). */
    dedupThreshold?: number;
    /**
     * Cross-runtime reuse-outcome summary (#268 phase 1 on-switch): when set, it SOFTLY re-orders gene selection by
     * how MCP-native agents fared reusing each gene (forwarded to runEvolutionCycle). Omit (the default) → no reuse
     * re-order → exactly today's behavior. The composition layer computes it from reuse-outcome events behind a flag.
     */
    reuseOutcomes?: ReuseOutcomeSummary;
    /** Observed `value.recall` events (#274 slice 3): folded into the same soft re-order as reuseOutcomes (lower
     *  weight) so transcript-observed recall influences selection. Forwarded to runEvolutionCycle. Omit → none. */
    recallEvents?: readonly ReuseOutcomeEvent[];
    /** Scoped local MemoryGraph seam. Queries and records structured outcome data only. */
    memoryGraph?: MemoryGraphProvider;
    /** Optional daemon-level explicit strategy preset name, e.g. EVOLVE_STRATEGY. */
    strategyName?: string;
    /** Emergency rollback for semantic IDF selection. Omit to keep IDF enabled. */
    disableSemanticIdf?: boolean;
    /** Experimental plateau selection policy. Omit to preserve engine-health + legacy drift. */
    selectionPolicy?: SelectionPolicy;
    /** Production relevance-guard rollout. Omit only for legacy/custom composition. */
    selectionGuard?: SelectionGuardMode;
    /** Optional score floor canary. Omit to keep the selector default of zero. */
    selectionFloor?: number;
    /** Optional evolvable personality store shared with CycleEngine and the exec prompt. */
    personality?: PersonalityStore;
    /** Test/custom seam: inject a runner instead of spawning a real agent. */
    agent?: AgentRunner;
    /** Test/custom seam: inject git instead of spawning git. */
    git?: GitRunner;
    gitPatchWriter?: GitPatchWriter;
    /**
     * Learning trace (Learning Ops slice 2): when set, each task run gets its own AgentRunTraceRecorder
     * (traceId = the cycleId) emitting run.started/model.called/tool.failed/run.completed, and a
     * LearningPacket draft is submitted here after the cycle. Best-effort: trace/packet failures never
     * change the verdict. Omit → zero trace work, byte-identical to today.
     */
    learningTrace?: {
        /** Where packet drafts go (file/memory/hub-adapter implementation). */
        packetSink: LearningPacketSink;
        /** Optional live per-event sink (e.g. FileTraceSink JSONL tail). */
        traceSink?: TraceSink;
        /** Hub packet sourceRepo column; default 'evolver-v2'. */
        sourceRepo?: string;
        /**
         * Proxy llm_turn fold (Learning Ops slice 5): when set, after the cycle (and BEFORE run.completed, so
         * sequence order holds) the run's wall-clock window of proxy trace records is read from `dir`
         * (llm-trace-*.jsonl day-files) and folded into the recorder via recordLlmTurn — real per-request
         * model.called + tool.called/tool.failed detail instead of only the bridge's coarse spawn event.
         * Correlation is the time window + session-first-turn heuristic (see trace/proxyTurns.ts). Best-effort:
         * a missing dir / unreadable file / no proxy degrades to zero folded turns, never a verdict change.
         */
        proxyTraces?: {
            /** Proxy trace day-file dir (events/paths.ts tracesDir()). */
            dir: string;
            /** Decryption material for encrypted trace envelopes (allowPartial is always forced on). */
            readOptions?: TraceReadOptions;
            /** Injected clock for deterministic tests. Default Date.now. */
            now?: () => number;
        };
    };
}
export interface ForcedGeneFields {
    forcedGeneId?: unknown;
    preferredGeneId?: unknown;
    selected_gene_id?: unknown;
    selectedGeneId?: unknown;
}
export declare function canonicalForcedGeneId(task: ForcedGeneFields): string | undefined;
export declare function normalizeAutoExecTask(task: AutoExecTask): AutoExecTask;
/**
 * Run one autonomous task end to end with every safety control composed (makeSafeExecute). Deny-by-default:
 * if task.repo is not within safety.allowedRoots, returns a 'refused' verdict and runs nothing. Otherwise seeds
 * the task's strategy as a local (trusted) gene, then drives a real evolution cycle and maps the result.
 */
export declare function runAutoExecTask(deps: AutoExecDeps, rawTask: AutoExecTask, safety: AutonomousSafety): Promise<AutoExecVerdict>;
/**
 * Single-flight re-entrancy guard for a poll-driven resident loop. A resident autoexec daemon polls on an
 * interval; if a pass outlives the poll period (a hung/slow agent), the next tick must NOT start a second
 * overlapping pass — that piled up runaway nested agents in an early scratch run. Wrap the pass: while one is
 * in flight, subsequent calls return { skipped: true } immediately instead of starting another.
 */
export declare function singleFlight<T>(fn: () => Promise<T>): () => Promise<T | {
    skipped: true;
}>;
/**
 * Process tasks strictly SEQUENTIALLY (one at a time, never overlapping) through `runOne`, collecting verdicts.
 * Sequential by construction — an autonomous agent edits a worktree and runs tools; concurrent passes would
 * contend. Combine with {@link singleFlight} so a poll tick that fires mid-drain is skipped, not stacked.
 */
export declare function drainTasks<T, V>(tasks: readonly T[], runOne: (task: T) => Promise<V>): Promise<V[]>;