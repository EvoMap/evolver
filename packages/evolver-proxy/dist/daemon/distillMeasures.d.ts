import type { hub as hubNs } from '@evomap/evolver-core';
type DistillOutcomeStatus = 'stored' | 'draft' | 'rejected' | 'skipped';
export interface DistillOutcome {
    at: string;
    status: DistillOutcomeStatus;
    reason?: string;
}
export interface DistillationStatus {
    window_hours: number;
    stored: number;
    drafts: number;
    /** Drafts the quality gate refused, by reason. */
    rejected: Record<string, number>;
    /** Requests that never became a draft (IR structure, references, contracts, repairs, too little to go on), by reason. */
    skipped: Record<string, number>;
}
/** An append-only JSON-lines file that keeps its newest `max` entries. */
export declare class BoundedJsonl<T> {
    private readonly path;
    private readonly max;
    private readonly options?;
    constructor(path: string, max: number, options?: {
        durable: true;
    } | undefined);
    read(): T[];
    append(entry: T): void;
}
export declare function distillOutcomeOf(result: hubNs.ConversationDistillResult, at: Date): DistillOutcome;
export declare class DistillOutcomeLog {
    private readonly log;
    constructor(assetStoreDir: string);
    record(outcome: DistillOutcome): void;
    summary(now: Date): DistillationStatus;
}
export {};