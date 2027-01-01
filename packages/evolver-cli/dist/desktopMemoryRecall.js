import { randomUUID } from 'node:crypto';
import { assetstore, events } from '@evomap/evolver-core';
import { runPromptRecallHook } from './promptRecallRuntime.js';
import { writeHookStdout } from './promptRecallShared.js';
// Supply a bounded first page only when the host opted into local vectors.
// Keep pagination positions but omit non-approved content and all source metadata.
export async function recallPage(library) {
    const page = await library.list('', 100);
    const items = page.items.map(({ assetId, title, state, review, kind, supersededBy, steps, conditions }) => kind === 'Gene' && state === 'active' && review === 'approved' && !supersededBy
        ? { assetId, title, state, review, kind, steps, conditions } : {});
    const result = { items, revision: page.revision, hasMore: page.hasMore };
    return Buffer.byteLength(JSON.stringify(result)) <= 256 * 1024 ? result : undefined;
}
export async function runDesktopMemoryRecall(prompt, terms, base, vectors) {
    const vectorPage = vectors ? await recallPage(new assetstore.ExperienceLibrary(events.assetsDir())).catch(() => undefined) : undefined;
    let written;
    // Settle the hook's receipt on the Desktop envelope, never on the intermediate hook JSON.
    const write = (raw, settle) => {
        const context = JSON.parse(raw)?.hookSpecificOutput?.additionalContext;
        const result = { vectorPage, context: typeof context === 'string' ? context : '', terms };
        const body = JSON.stringify({ ...base, ok: true, result }) + '\n';
        written = false;
        return writeHookStdout(body, {
            onSettled: ok => { written = ok; settle?.(ok); },
        });
    };
    try {
        await runPromptRecallHook(['--hook-stdin'], {
            env: { ...process.env, EVOLVER_RECALL_VARIANTS: '1', EVOLVER_RECALL_MODE: 'enforce', EVOLVER_RECALL_CONTENT: 'strategy' },
            readHookInput: () => JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: randomUUID(), cwd: process.cwd(), prompt }),
            stdout: write,
            stdoutWithSettlement: write,
        });
    }
    catch (error) {
        if (written === undefined)
            throw error;
        return 1; // Never send a second envelope after dispatch, even on a broken pipe.
    }
    if (written === undefined)
        throw Error('memory_failed');
    return written ? 0 : 1;
}