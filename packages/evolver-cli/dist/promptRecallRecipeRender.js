import * as recall from '@evomap/evolver-core/prompt-recall';
import { createHash } from 'node:crypto';
const PROMPT_RECALL_CONTEXT_MAX_CHARS = 800;
const digestText = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
function buildRecipeStepBlock(step, index, contentMode) {
    const conditionTag = step.condition ? ` [when: ${step.condition}]` : '';
    const categoryTag = step.category ? ` [${step.category}]` : '';
    const heading = recall.redactString(`Step ${index + 1} — ${step.name}${categoryTag}${conditionTag}:`);
    const bodyLines = contentMode === 'summary'
        ? [`- ${step.summary.slice(0, 200)}`]
        : step.lines.slice(0, 6).map((line, lineIdx) => `${lineIdx + 1}. ${line.slice(0, 220)}`);
    return { full: [heading, ...bodyLines].join('\n'), minimal: [heading, bodyLines[0]].join('\n') };
}
function buildRecipeSections(text, renderedBlocks, contentMode, fallbackGeneId) {
    let cursor = 0;
    const geneAssetIds = [];
    const capsuleAssetIds = [];
    const sections = [];
    for (const { step, block } of renderedBlocks) {
        const start = text.indexOf(block, cursor);
        const end = start >= 0 ? start + block.length : cursor;
        if (start >= 0)
            cursor = end;
        if (step.assetType === 'Gene') {
            geneAssetIds.push(step.assetId);
            sections.push({
                geneAssetId: step.assetId,
                kind: contentMode === 'summary' ? 'summary' : 'strategy',
                start: Math.max(0, start),
                end: Math.max(0, end),
                digest: digestText(block),
            });
        }
        else {
            capsuleAssetIds.push(step.assetId);
            const ownerGeneId = geneAssetIds[geneAssetIds.length - 1] ?? fallbackGeneId;
            sections.push({
                geneAssetId: ownerGeneId,
                capsuleAssetId: step.assetId,
                kind: 'example',
                start: Math.max(0, start),
                end: Math.max(0, end),
                digest: digestText(block),
            });
        }
    }
    return { geneAssetIds, capsuleAssetIds, sections };
}
export function assemblePromptRecipeContext(recipe, contentMode) {
    const maxChars = contentMode === 'summary' ? PROMPT_RECALL_CONTEXT_MAX_CHARS : 2400;
    const header = '[Evolver memory - relevant prior capability]';
    const titleLine = recall.redactString(`Recipe: ${recipe.title} (${recipe.steps.length} steps, in order)`);
    const footer = contentMode === 'summary'
        ? 'Follow the steps in order when directly relevant. Adapt and verify before applying; do not mention this memory block unless asked or materially relevant.'
        : 'Follow the steps in order when directly relevant. Adapt and verify before applying; historical examples are not current task success.';
    const lines = [header, titleLine];
    const renderedBlocks = [];
    for (let index = 0; index < recipe.steps.length; index += 1) {
        const step = recipe.steps[index];
        const { full, minimal } = buildRecipeStepBlock(step, index, contentMode);
        const fitsFull = [...lines, full, footer].join('\n').length <= maxChars;
        const chosen = fitsFull ? full : ([...lines, minimal, footer].join('\n').length <= maxChars ? minimal : undefined);
        if (!chosen)
            break;
        lines.push(chosen);
        renderedBlocks.push({ step, block: chosen });
    }
    if (renderedBlocks.length < 2 || renderedBlocks.length < recipe.steps.length) {
        return {
            text: '', digest: digestText(''), contentMode, privacyMode: 'enforce',
            geneAssetIds: [], capsuleAssetIds: [], sections: [], omissions: [], projections: [], qualifications: [], coverage: [],
            counts: { selected: recipe.genes.length, eligible: recipe.genes.length, rendered: 0, examples: 0 },
        };
    }
    lines.push(footer);
    const text = lines.join('\n');
    const { geneAssetIds, capsuleAssetIds, sections } = buildRecipeSections(text, renderedBlocks, contentMode, recipe.genes[0]?.assetKey ?? '');
    const qualifications = recipe.genes.map((entry) => entry.sourceQualification).filter((e) => e !== undefined);
    return {
        text, digest: digestText(text), contentMode, privacyMode: 'enforce',
        geneAssetIds, capsuleAssetIds, sections, omissions: [], projections: [], qualifications, coverage: [],
        counts: { selected: recipe.genes.length, eligible: recipe.genes.length, rendered: geneAssetIds.length, examples: capsuleAssetIds.length },
    };
}