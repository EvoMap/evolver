import type { GeneCandidateInput, SelectionInput } from './geneSelection.js';
import type { SemanticIdfProfile } from '../signals/expand.js';
export interface RecipeCandidateStep {
    assetId: string;
    assetType: 'Gene' | 'Capsule';
    position: number;
    geneId?: string;
    condition?: string;
    optional?: boolean;
    signalsMatch?: readonly string[];
    summary?: string;
    strategy?: readonly string[];
}
export interface RecipeCandidateInput {
    recipeId: string;
    title: string;
    description?: string;
    /** Optional recipe-level signal patterns; combined with step-level signals for compound matching. */
    signalsMatch?: readonly string[];
    steps: readonly RecipeCandidateStep[];
    /** Historical recipe-level success rate in [0,1]. */
    successRate?: number;
    /** Historical recipe reuse count. */
    reuseCount?: number;
    /** Credit cost per execution (0 = free public recipe). */
    creditCost?: number;
}
export interface SelectedRecipeStep {
    position: number;
    assetId: string;
    assetType: 'Gene' | 'Capsule';
    geneId?: string;
    condition?: string;
    optional?: boolean;
    summary?: string;
    strategy?: string[];
}
export interface SelectedRecipeDecision {
    recipeId: string;
    title: string;
    score: number;
    /** Distinct live signals covered across the recipe's steps. */
    matchedSignals: string[];
    /** Number of steps whose signals matched at least one live signal (compound coverage). */
    matchedStepCount: number;
    /** Ordered expanded steps ready for execution. */
    steps: SelectedRecipeStep[];
    reasons: string[];
}
type MatchScorer = (signals: readonly string[], candidate: GeneCandidateInput, semanticProfile: SemanticIdfProfile | undefined) => {
    score: number;
};
export declare function selectRecipeCandidate(input: SelectionInput, semanticProfile: SemanticIdfProfile | undefined, scoreMatch: MatchScorer, floor: number, bestSingleGeneScore: number): SelectedRecipeDecision | undefined;
export {};