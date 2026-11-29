import * as recall from '@evomap/evolver-core/prompt-recall';
export { assemblePromptRecipeContext } from './promptRecallRecipeRender.js';
export interface PromptRecallRecipeStepInput {
    assetId?: string;
    asset_id?: string;
    assetType?: 'Gene' | 'Capsule';
    asset_type?: 'Gene' | 'Capsule';
    position?: number;
    condition?: string;
    optional?: boolean;
    parameters?: Record<string, unknown>;
}
export interface PromptRecallRecipeInput {
    id?: string;
    recipeId?: string;
    recipe_id?: string;
    title?: string;
    description?: string;
    signals_match?: readonly string[];
    steps?: readonly PromptRecallRecipeStepInput[];
}
interface RankedPromptGeneLike {
    gene: recall.AssetRecord;
    literalHits: number;
    semanticScore: number;
    assetKey: string;
    sourceQualification?: recall.SourceEligibilityReceipt;
}
export interface ResolvedPromptRecipeStep {
    position: number;
    assetId: string;
    assetType: 'Gene' | 'Capsule';
    name: string;
    category?: string;
    condition?: string;
    lines: string[];
    summary: string;
    gene?: recall.AssetRecord;
    sourceQualification?: recall.SourceEligibilityReceipt;
}
export interface RankedPromptRecipe {
    recipeId: string;
    title: string;
    matchedStepCount: number;
    compoundHits: number;
    semanticScore: number;
    steps: ResolvedPromptRecipeStep[];
    genes: RankedPromptGeneLike[];
}
export interface RecipeMatcherContext {
    approved: readonly recall.AssetRecord[];
    receipts: ReadonlyMap<string, recall.SourceEligibilityReceipt>;
    bestSingleGeneHits: number;
    countHits: (patterns: readonly string[]) => number;
    scoreGene: (gene: recall.AssetRecord, patterns: readonly string[]) => number;
    genePatterns: (gene: recall.AssetRecord) => string[];
}
export declare function readLocalRecipesBounded(store: recall.AssetStoreProvider, env: NodeJS.ProcessEnv, signal: AbortSignal, isExpired: () => boolean): Promise<PromptRecallRecipeInput[]>;
export declare function lineageRecipesFromApproved(approved: readonly recall.AssetRecord[]): PromptRecallRecipeInput[];
export declare function selectPromptRecipe(recipes: readonly PromptRecallRecipeInput[], ctx: RecipeMatcherContext): RankedPromptRecipe | undefined;