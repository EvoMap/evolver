import { type verify } from '@evomap/evolver-core';
import type { VerificationContext } from './observedEvidence.js';
export declare class RecordedTreeMismatch extends Error {
}
/** All checkout and patch operations use our own config and index, even for a linked source worktree. */
export declare function createRecordedCheckout(context: VerificationContext, parent: string): Promise<string>;
/** A check recorded in a directory the recorded tree lacks ran somewhere else (a scratch dir), so no rerun can reach it. */
export declare function hasEveryCheckDirectory(copy: string, checks: readonly verify.ObservedCheck[]): boolean;