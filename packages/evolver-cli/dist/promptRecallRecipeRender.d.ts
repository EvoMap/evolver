import * as recall from '@evomap/evolver-core/prompt-recall';
import type { RankedPromptRecipe } from './promptRecallRecipes.js';
export declare function assemblePromptRecipeContext(recipe: RankedPromptRecipe, contentMode: recall.GeneContextContentMode): recall.AssembledGeneContext;