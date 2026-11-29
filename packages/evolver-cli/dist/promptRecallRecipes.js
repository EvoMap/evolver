import * as recall from '@evomap/evolver-core/prompt-recall';
import { open as openFile } from 'node:fs/promises';
import { join } from 'node:path';
export { assemblePromptRecipeContext } from './promptRecallRecipeRender.js';
const PROMPT_RECALL_RECIPE_MAX_BYTES = 256 * 1024;
const PROMPT_RECALL_MAX_RECIPES = 128;
const PROMPT_RECALL_MAX_RECIPE_STEPS = 12;
const PROMPT_RECALL_SIGNAL_PATTERNS = 16;
const PROMPT_RECALL_SIGNAL_PATTERN_CHARS = 512;
const PROMPT_RECALL_GENE_FIELD_CHARS = 512;
function singleLineSafe(value, limit) {
    if (typeof value !== 'string')
        return '';
    return recall.redactString(value.slice(0, limit).replace(/\s+/g, ' ').trim());
}
function normalizedStepLines(value) {
    if (!Array.isArray(value))
        return [];
    const out = [];
    for (const item of value) {
        const cleaned = singleLineSafe(item, PROMPT_RECALL_GENE_FIELD_CHARS);
        if (cleaned)
            out.push(cleaned);
        if (out.length >= 8)
            break;
    }
    return out;
}
function parseRecipeLines(raw, isExpired) {
    const out = [];
    for (const line of raw.split('\n')) {
        if (out.length >= PROMPT_RECALL_MAX_RECIPES || isExpired())
            break;
        const trimmed = line.trim();
        if (!trimmed)
            continue;
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
                out.push(parsed);
        }
        catch { /* ignore malformed local cache lines */ }
    }
    return out;
}
export async function readLocalRecipesBounded(store, env, signal, isExpired) {
    if (isExpired())
        return [];
    const baseDir = typeof store.baseDir === 'string'
        ? store.baseDir
        : recall.assetsDir(env);
    let handle;
    try {
        handle = await openFile(join(baseDir, 'recipes.jsonl'), 'r');
        if (isExpired())
            return [];
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size === 0 || stat.size > PROMPT_RECALL_RECIPE_MAX_BYTES)
            return [];
        const raw = await handle.readFile({ encoding: 'utf8', signal });
        return parseRecipeLines(raw, isExpired);
    }
    catch {
        return [];
    }
    finally {
        await handle?.close().catch(() => undefined);
    }
}
export function lineageRecipesFromApproved(approved) {
    const knownIds = new Set(approved.map((gene) => gene.asset_id).filter(Boolean));
    const derived = [];
    for (const gene of approved) {
        const meta = gene['generation_meta'];
        const reused = meta && typeof meta === 'object' && !Array.isArray(meta)
            ? meta['reused_asset_ids']
            : undefined;
        if (!Array.isArray(reused) || reused.length === 0)
            continue;
        const prereqs = reused.filter((id) => typeof id === 'string' && id !== gene.asset_id && knownIds.has(id));
        if (prereqs.length === 0)
            continue;
        const capped = prereqs.slice(0, PROMPT_RECALL_MAX_RECIPE_STEPS - 1);
        derived.push({
            id: `dna:${gene.asset_id.slice(0, 24)}`,
            title: singleLineSafe(gene['summary'] ?? gene['id'] ?? gene.asset_id, 120) || 'Verified multi-step DNA',
            steps: [
                ...capped.map((assetId, index) => ({ assetId, assetType: 'Gene', position: index })),
                { assetId: gene.asset_id, assetType: 'Gene', position: capped.length, condition: `after_step_${capped.length - 1}_verified` },
            ],
        });
    }
    return derived;
}
function orderedStepSpecs(steps) {
    const seen = new Set();
    return steps
        .filter((step) => Boolean(step && typeof (step.assetId ?? step.asset_id) === 'string'))
        .map((step, idx) => ({
        assetId: String(step.assetId ?? step.asset_id).trim(),
        assetType: (step.assetType ?? step.asset_type) === 'Capsule' ? 'Capsule' : 'Gene',
        position: typeof step.position === 'number' && Number.isFinite(step.position) ? step.position : idx,
        condition: singleLineSafe(step.condition, 160) || undefined,
        optional: step.optional === true,
        parameters: step.parameters && typeof step.parameters === 'object' && !Array.isArray(step.parameters) ? step.parameters : undefined,
    }))
        .sort((a, b) => a.position - b.position)
        .filter((step) => Boolean(step.assetId) && !seen.has(step.assetId) && Boolean(seen.add(step.assetId)))
        .slice(0, PROMPT_RECALL_MAX_RECIPE_STEPS);
}
function resolveGeneStep(step, position, approvedById, ctx) {
    const gene = approvedById.get(step.assetId);
    if (!gene)
        return null;
    const patterns = ctx.genePatterns(gene);
    const hits = ctx.countHits(patterns);
    const semantic = ctx.scoreGene(gene, patterns);
    const summary = singleLineSafe(gene['summary'], 240);
    const lines = normalizedStepLines(gene['strategy']);
    const effectiveLines = lines.length > 0 ? lines : (summary ? [summary] : []);
    if (effectiveLines.length === 0)
        return null;
    const category = singleLineSafe(gene['category'], 96) || undefined;
    const qualification = ctx.receipts.get(gene.asset_id);
    return {
        hits,
        semantic,
        resolved: {
            position, assetId: gene.asset_id, assetType: 'Gene',
            name: singleLineSafe(gene['id'] ?? gene.asset_id, 128),
            ...(category ? { category } : {}),
            ...(step.condition ? { condition: step.condition } : {}),
            lines: effectiveLines, summary: summary || effectiveLines[0], gene,
            ...(qualification ? { sourceQualification: qualification } : {}),
        },
        ranked: {
            gene, literalHits: hits, semanticScore: semantic, assetKey: String(gene.asset_id).slice(0, 128),
            ...(qualification ? { sourceQualification: qualification } : {}),
        },
    };
}
function resolveCapsuleStep(step, position) {
    const strategy = normalizedStepLines(step.parameters?.['strategy']);
    const summary = singleLineSafe(step.parameters?.['summary'], 240);
    const lines = strategy.length > 0 ? strategy : (summary ? [`Verified case: ${summary}`] : []);
    if (lines.length === 0)
        return null;
    return {
        position, assetId: step.assetId, assetType: 'Capsule',
        name: summary ? summary.slice(0, 80) : step.assetId.slice(0, 48),
        ...(step.condition ? { condition: step.condition } : {}),
        lines, summary: summary || lines[0],
    };
}
function resolveAllSteps(specs, approvedById, ctx) {
    const steps = [];
    const genes = [];
    let matchedStepCount = 0;
    let stepHits = 0;
    let semanticScore = 0;
    for (const spec of specs) {
        if (spec.assetType === 'Gene') {
            const resolved = resolveGeneStep(spec, steps.length, approvedById, ctx);
            if (!resolved) {
                if (!spec.optional)
                    return null;
                continue;
            }
            if (resolved.hits > 0)
                matchedStepCount += 1;
            stepHits += resolved.hits;
            semanticScore += resolved.semantic;
            steps.push(resolved.resolved);
            genes.push(resolved.ranked);
        }
        else {
            const resolved = resolveCapsuleStep(spec, steps.length);
            if (!resolved) {
                if (!spec.optional)
                    return null;
                continue;
            }
            steps.push(resolved);
        }
    }
    return { steps, genes, matchedStepCount, stepHits, semanticScore };
}
function evaluateOnePromptRecipe(recipe, approvedById, ctx) {
    const recipeId = singleLineSafe(recipe.recipeId ?? recipe.recipe_id ?? recipe.id, 128);
    if (!recipeId || !Array.isArray(recipe.steps) || recipe.steps.length < 2)
        return undefined;
    const resolved = resolveAllSteps(orderedStepSpecs(recipe.steps), approvedById, ctx);
    if (!resolved || resolved.steps.length < 2 || resolved.genes.length === 0)
        return undefined;
    const recipePatterns = Array.isArray(recipe.signals_match)
        ? recipe.signals_match.slice(0, PROMPT_RECALL_SIGNAL_PATTERNS)
            .filter((p) => typeof p === 'string' && p.length <= PROMPT_RECALL_SIGNAL_PATTERN_CHARS)
        : [];
    const compoundHits = resolved.stepHits + (recipePatterns.length > 0 ? ctx.countHits(recipePatterns) : 0);
    if (resolved.matchedStepCount < 2 && !(compoundHits >= 2 && compoundHits > ctx.bestSingleGeneHits))
        return undefined;
    return {
        recipeId,
        title: singleLineSafe(recipe.title, 120) || recipeId,
        matchedStepCount: resolved.matchedStepCount,
        compoundHits,
        semanticScore: resolved.semanticScore,
        steps: resolved.steps,
        genes: resolved.genes,
    };
}
function isBetterPromptRecipe(candidate, best) {
    if (!best)
        return true;
    if (candidate.matchedStepCount !== best.matchedStepCount)
        return candidate.matchedStepCount > best.matchedStepCount;
    if (candidate.compoundHits !== best.compoundHits)
        return candidate.compoundHits > best.compoundHits;
    if (candidate.semanticScore !== best.semanticScore)
        return candidate.semanticScore > best.semanticScore;
    return candidate.recipeId.localeCompare(best.recipeId) < 0;
}
export function selectPromptRecipe(recipes, ctx) {
    if (recipes.length === 0 || ctx.approved.length === 0)
        return undefined;
    const approvedById = new Map();
    for (const gene of ctx.approved) {
        approvedById.set(gene.asset_id, gene);
        if (typeof gene['id'] === 'string' && gene['id'])
            approvedById.set(gene['id'], gene);
    }
    let best;
    for (const recipe of recipes) {
        const candidate = evaluateOnePromptRecipe(recipe, approvedById, ctx);
        if (candidate && isBetterPromptRecipe(candidate, best))
            best = candidate;
    }
    return best;
}