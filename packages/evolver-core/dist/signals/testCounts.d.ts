import type { SignalSourceTurn } from './extractor.js';
export declare function testCounts(raw: string): {
    text: string;
    conflict: boolean;
    passed: boolean;
};
export declare function hasUnresolvedTestFailures(turns: readonly SignalSourceTurn[]): boolean;