import type { AssetRecord } from './capability.js';
export declare function asRecord(value: unknown): Record<string, unknown> | null;
export declare function assetType(asset: Record<string, unknown>): string;
export declare function assetId(asset: Record<string, unknown>): string;
export declare function cleanLine(value: unknown, maxChars?: number): string;
export declare function cleanStringList(value: unknown, maxItems?: number, maxChars?: number): string[];
export declare function assetSummary(asset: Record<string, unknown>): string;
export declare function assetSignals(asset: Record<string, unknown>): string[];
export declare function capsuleOutcomeStatus(asset: Record<string, unknown>): string | undefined;
/**
 * Extract structured, non-empty strategy lines for a Capsule so Recipe step expanders
 * (including evolver-agent-plugin `shownStepsOf`) can render Capsule steps instead of
 * dropping 1G+1C Recipes as `missing_steps`.
 */
export declare function extractCapsuleStrategyLines(capsule: Record<string, unknown>, parentGene?: Record<string, unknown>): string[];
/**
 * Enrich a fetched Capsule view with normalized structured strategy lines when its
 * `strategy` field is absent or empty. Does not mutate the input object or alter `asset_id`.
 */
export declare function enrichCapsuleForStepRecall(asset: AssetRecord): AssetRecord;
export declare function buildCapsuleStepParameters(capsule: AssetRecord, parentGene?: AssetRecord): Record<string, unknown> | undefined;