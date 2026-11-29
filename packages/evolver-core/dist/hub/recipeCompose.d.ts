import type { AssetRecord, HubCapability, RecipeAssetType, RecipeStep } from './capability.js';
export { enrichCapsuleForStepRecall, extractCapsuleStrategyLines } from './recipeCapsuleStep.js';
export declare const RECIPE_COMPOSE_FLAG = "compose_recipe";
export interface RecipeDnaStepInput {
    assetId?: string;
    asset_id?: string;
    assetType?: RecipeAssetType;
    asset_type?: RecipeAssetType;
    condition?: string;
    optional?: boolean;
    verified?: boolean;
    summary?: string;
    signals?: readonly string[];
    signals_match?: readonly string[];
    preconditions?: readonly string[];
    strategy?: readonly string[];
    parameters?: Record<string, unknown>;
}
export interface RecipeComposeInput {
    title?: string;
    description?: string;
    assets?: readonly unknown[];
    source?: unknown;
    pricePerExecution?: number;
    /** Optional explicit ordered verified Gene/DNA steps from a multi-step task or session settlement. */
    dna_steps?: readonly unknown[];
    verified_genes?: readonly unknown[];
    gene_sequence?: readonly unknown[];
    /** Optional verified reused Gene asset_ids executed prior to a newly distilled Gene. */
    reused_asset_ids?: readonly unknown[];
    [k: string]: unknown;
}
export interface RecipeComposeResult {
    attempted: boolean;
    ok: boolean;
    reason?: string;
    recipeId?: string;
    status?: string;
}
export declare function recipeComposeRequested(payload: RecipeComposeInput): boolean;
export declare function recipeAssetsFromPayload(payload: RecipeComposeInput): {
    gene?: AssetRecord;
    capsule?: AssetRecord;
    genes: AssetRecord[];
    capsules: AssetRecord[];
};
/**
 * Build ordered Recipe steps from a publish or distillation payload.
 * Supports both true multi-Gene DNA sequences with ordered handoff conditions
 * and 1G+1C bundles with structured Capsule summary/strategy parameters.
 */
export declare function buildRecipeStepsFromPayload(payload: RecipeComposeInput): RecipeStep[];
/**
 * After a Gene/Capsule bundle is accepted by Hub, compose a Recipe as the
 * preferred public artifact. Missing recipe capability or missing verified Gene
 * is a no-op, never a publish failure.
 */
export declare function composeRecipeAfterAssetPublish(hub: Pick<HubCapability, 'recipes'>, payload: RecipeComposeInput): Promise<RecipeComposeResult>;