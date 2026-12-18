import type { VerificationContext } from './observedEvidence.js';
/** All checkout and patch operations use our own config and index, even for a linked source worktree. */
export declare function createRecordedCheckout(context: VerificationContext, parent: string): Promise<string>;
export declare function withValidationCopy<T>(context: VerificationContext, scratchDir: string, use: (root: string) => Promise<T>): Promise<T | 'not_reproducible' | 'git_setup_failed'>;