import type { RecordLine } from './sessionGeneIr.js';
type CheckKind = 'typecheck' | 'lint' | 'test' | 'build';
/** What a failing check printed, reduced to what recall can match deterministically: the kind of check and its error codes. */
export interface FailureSignature {
    check: CheckKind;
    codes: string[];
}
/**
 * The signature of the failing check the evidence quotes: its kind and the error codes it printed, minus any code the
 * same check also printed when it passed, so the signature matches the red run and never the green one. None when no
 * quote falls in a failing check's output or no code survives.
 */
export declare function failureSignatureOf(record: readonly RecordLine[], evidence: readonly string[]): FailureSignature | undefined;
export {};