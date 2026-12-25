import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { algo, assetstore, events, exec, hub, signals, verify } from '@evomap/evolver-core';
const { NO_EXECUTABLE_VALIDATION } = algo;
// Same placeholder shapes kautoValidator rejects: a `--version`/`-v` identity check is not evidence of behavior.
const IDENTITY_VERIFIER_RE = /^(?:node|python3?|ruby|deno|bun|go|java|npm|pnpm|yarn)\s+(?:--?v(?:ersion)?|-V)\s*$/i;
import { runRequiredSandboxedValidation } from './requiredSandboxValidation.js';
const DEFAULT_MIN_CAPSULES = 10;
const DEFAULT_MAX_CAPSULES = 24;
const DEFAULT_MIN_SUCCESS_SCORE = 0.7;
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_VALIDATION_TIMEOUT_MS = 20_000;
const DEFAULT_COOLDOWN_MS = 1_800_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_HASH_CAP = 32;
const DEFAULT_DUP_JACCARD = 0.8;
const HEAVY_VALIDATION_RE = /\b(validate-suite|jest|mocha)\b|(?:^|\s)--test\b|\b(?:pnpm|npm)\s+(?:test|vitest)\b|test\/[^ ]*\.test\.(?:c|m)?js/i;
export function autoDistillLlmStatePath(home = events.evomapHome()) {
    return join(home, 'evolution', 'auto-distill-llm-state.json');
}
function envInt(env, name, fallback) {
    const n = Number.parseInt(String(env[name] ?? ''), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}
function envFloat(env, name, fallback) {
    const n = Number.parseFloat(String(env[name] ?? ''));
    return Number.isFinite(n) && n > 0 ? n : fallback;
}
function resolveMode(env, explicit) {
    const raw = String(explicit ?? env['EVOLVER_AUTO_DISTILL_LLM'] ?? 'off').trim().toLowerCase();
    return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}
function emptyState() {
    return { version: 1, p3_llm: { by_hash: {} } };
}
function readState(path) {
    if (!existsSync(path))
        return emptyState();
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    const byHash = parsed.p3_llm && typeof parsed.p3_llm === 'object' && parsed.p3_llm.by_hash && typeof parsed.p3_llm.by_hash === 'object'
        ? parsed.p3_llm.by_hash
        : {};
    return { version: 1, p3_llm: { by_hash: byHash } };
}
function writeState(path, state) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmp, path);
}
function capByHash(byHash, cap) {
    const keys = Object.keys(byHash);
    if (keys.length <= cap)
        return byHash;
    const age = (key) => {
        const rec = byHash[key] ?? {};
        return Math.max(Date.parse(rec.shadowed_at ?? '') || 0, Date.parse(rec.enforced_at ?? '') || 0, Date.parse(rec.last_attempt_at ?? '') || 0);
    };
    const evictionOrder = [
        ...keys.filter((key) => !byHash[key]?.enforced_at).sort((a, b) => age(a) - age(b)),
        ...keys.filter((key) => byHash[key]?.enforced_at).sort((a, b) => age(a) - age(b)),
    ];
    for (const key of evictionOrder) {
        if (Object.keys(byHash).length <= cap)
            break;
        delete byHash[key];
    }
    return byHash;
}
function patchState(path, dataHash, patch, cap) {
    try {
        const state = readState(path);
        const current = state.p3_llm.by_hash[dataHash] ?? { shadowed_at: null, enforced_at: null, enforced_gene_id: null, failed_attempts: 0, last_attempt_at: null };
        const next = { ...current, ...patch };
        if (patch.failed_attempts_inc)
            next.failed_attempts = (current.failed_attempts ?? 0) + 1;
        delete next.failed_attempts_inc;
        state.p3_llm.by_hash[dataHash] = next;
        state.p3_llm.by_hash = capByHash(state.p3_llm.by_hash, cap);
        writeState(path, state);
        return true;
    }
    catch {
        return false;
    }
}
export function p3Decide(mode, rec, nowMs, opts = {}) {
    if (rec?.enforced_at)
        return 'enforced_idempotent_skip';
    if (mode === 'shadow' && rec?.shadowed_at)
        return 'shadow_idempotent_skip';
    if ((rec?.failed_attempts ?? 0) >= (opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS))
        return 'failed_exhausted';
    const lastAttempt = Date.parse(rec?.last_attempt_at ?? '');
    if ((rec?.failed_attempts ?? 0) > 0 && lastAttempt > 0 && nowMs - lastAttempt < (opts.cooldownMs ?? DEFAULT_COOLDOWN_MS))
        return 'p3_cooldown';
    const unverified = Date.parse(rec?.unverified_at ?? '');
    if (unverified > 0 && nowMs - unverified < (opts.cooldownMs ?? DEFAULT_COOLDOWN_MS))
        return 'p3_cooldown';
    return 'spawn';
}
function normalizedSignals(record) {
    const raw = record['signals_match'];
    return Array.isArray(raw) ? raw.map(String).filter(Boolean) : [];
}
/**
 * Resolve a distilled candidate's hard scope facets against the vocabulary the existing genes actually declare.
 *
 * This closes the failure the autonomous-scope experiment isolated (bench/thesis/result-recovery-autoscope-joint-metric.json):
 * a distiller told that `required:<tag>` is a hard facet chose one in 5/5 runs and aimed it at the right dimension, but
 * wrote `required:v2` where the live signal is `rounding-v2`. A facet is matched against live signals, so it never
 * matched and the asset was never eligible anywhere. The distiller cannot be blamed for that: it reads solved code and
 * never observes the retrieval vocabulary. Here the substrate supplies what it cannot see.
 *
 * Conservative by construction: only an exact hit or a single unambiguous qualifier relation is rewritten. Ambiguous
 * and unknown tags are left EXACTLY as the distiller wrote them, because silently retargeting a scope key on a weak
 * similarity would be a worse governance failure than an unmatched facet — scope decides what enters agent context.
 */
export function resolveCandidateScopeFacets(candidate, existingGenes) {
    const tags = candidate.signals_match?.map(String) ?? [];
    if (tags.length === 0 || existingGenes.length === 0)
        return { candidate, rewrites: [] };
    const vocab = signals.scopeVocabularyFromRecords(existingGenes);
    const rewrites = [];
    const next = tags.map((tag) => {
        if (!tag.startsWith('required:'))
            return tag;
        const r = signals.resolveScopeTag(tag, vocab);
        if (r.status !== 'resolved')
            return tag;
        const to = `required:${r.resolved}`;
        rewrites.push({ from: tag, to });
        return to;
    });
    return rewrites.length > 0 ? { candidate: { ...candidate, signals_match: next }, rewrites } : { candidate, rewrites: [] };
}
function existingGeneRefs(records) {
    return records.map((record) => ({
        id: typeof record['id'] === 'string' ? record['id'] : undefined,
        signals_match: normalizedSignals(record),
    }));
}
function isSuccessCapsule(record, minSuccessScore) {
    const outcome = record['outcome'];
    if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome))
        return false;
    const typedOutcome = outcome;
    if (typedOutcome.status !== 'success')
        return false;
    if (typedOutcome.score === undefined || typedOutcome.score === null)
        return true;
    const score = typeof typedOutcome.score === 'number' ? typedOutcome.score : Number.parseFloat(String(typedOutcome.score));
    return Number.isFinite(score) && score >= minSuccessScore;
}
function capsuleDigestView(record) {
    return {
        id: record['id'],
        asset_id: record.asset_id,
        gene: record['gene'],
        trigger: record['trigger'],
        summary: record['summary'],
        outcome: record['outcome'],
    };
}
function hashCapsules(capsules) {
    const stable = capsules.map(capsuleDigestView).sort((a, b) => String(a['asset_id'] ?? a['id']).localeCompare(String(b['asset_id'] ?? b['id'])));
    return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}
async function collectDistillInput(store, maxCapsules, minSuccessScore) {
    // Bound the prompt, not the history searched for qualifying successes.
    const successCapsules = store.listLatestMatching('Capsule', Math.min(maxCapsules, 10_000), record => isSuccessCapsule(record, minSuccessScore));
    const existingGenes = await store.list('Gene', 10_000);
    return { dataHash: hashCapsules(successCapsules), successCapsules, existingGenes };
}
function buildDistillPrompt(input, redact = true) {
    const rawCapsules = input.successCapsules.map(capsuleDigestView);
    const rawGenes = input.existingGenes.map((gene) => ({
        id: gene['id'],
        category: gene['category'],
        signals_match: gene['signals_match'],
        summary: gene['summary'],
    }));
    const capsules = redact ? hub.redactDeep(rawCapsules) : rawCapsules;
    const genes = redact ? hub.redactDeep(rawGenes) : rawGenes;
    // Scope-language alignment (review ②): show the model the signals the store ACTUALLY uses BEFORE it chooses a
    // scope facet. The autonomous-scope experiment (result-recovery-autoscope-joint-metric.json) isolated the
    // failure as structural, not a model weakness — the distiller reads solved source code and never observes the
    // retrieval vocabulary its consumers present, so it wrote `required:v2` where the live signal was `rounding-v2`
    // and the asset matched nothing. `resolveCandidateScopeFacets` corrects that post-hoc only for the single
    // unambiguous qualifier relation; surfacing the real vocabulary up front lets the model pick a signal that
    // EXISTS in the first place, covering the ambiguous/unknown cases the post-hoc rewrite deliberately refuses to
    // guess. Descriptive, not prescriptive: it does not forbid a genuinely new signal, only makes the real ones visible.
    const vocab = signals.scopeVocabularyFromRecords(input.existingGenes);
    return [
        'You are synthesizing one high-quality EvoMap Gene from recurring successful Capsules.',
        'Return only JSON. Do not use markdown. Do not include commentary.',
        '',
        'Rules:',
        '- Produce a single Gene object.',
        '- Prefer generic reusable signals, not one-off file names or secrets.',
        '- Strategy steps must be concrete, defensive, and reusable.',
        '- Validation must be a real check that runs. Omit the field when nothing light can run (intake marks it "no executable validation"). Do not use identity checks like node --version, test suites, node --test, jest, mocha, or node -e.',
        '- Avoid duplicating existing genes.',
        // Scope facets are matched against LIVE retrieval signals, so a facet naming a signal that does not exist is
        // dead on arrival. Reuse a signal from OBSERVED_SIGNALS below when it names the scope you mean; only invent a
        // new signal for a genuinely new scope dimension. For a hard scope facet write `required:<signal>` using the
        // EXACT signal string as it appears there (e.g. `required:rounding-v2`, never a bare qualifier like `required:v2`).
        '- Scope signals must name signals that exist: reuse an OBSERVED_SIGNALS entry verbatim unless the scope is genuinely new.',
        // K_auto coordinates (optional but preferred). Intake fills honest defaults when omitted; when present they
        // must use closed vocabularies so the gene can enter automatic claim-level governance.
        '- Optional K_auto fields: claims (closed predicates), scope.signals (prefer namespaced terms like capability:<signal> or repo:org/name), runtime_profile, verifier_profile.',
        '- claims[].predicate MUST be one of: source_of_truth, requires_service, requires_tool, forbids_action, output_contract, ordering_constraint, environment_precondition.',
        '',
        'Required JSON shape:',
        '{"type":"Gene","id":"gene_distilled_<descriptive-kebab-name>","summary":"...","category":"repair|optimize|innovate|explore","signals_match":["signal"],"preconditions":["condition"],"strategy":["step"],"constraints":{"max_files":3,"forbidden_paths":[".git","node_modules"]},"validation":["node --version"],"claims":[{"predicate":"output_contract","kind":"behavioral"}],"scope":{"signals":["capability:signal"]},"runtime_profile":{"runtime":"model-id","env_class":"local"},"verifier_profile":{"verifier":"evolver-sandboxed-validation","decision":"pass"}}',
        '',
        `DATA_HASH: ${input.dataHash}`,
        'OBSERVED_SIGNALS (signal (asset_count), most-used first — reuse these exact strings for scope):',
        signals.renderScopeVocabulary(vocab),
        '',
        'SUCCESS_CAPSULES:',
        JSON.stringify(capsules, null, 2),
        '',
        'EXISTING_GENES:',
        JSON.stringify(genes, null, 2),
    ].join('\n');
}
function isRecord(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function findJsonObjects(text) {
    const s = String(text ?? '');
    const out = [];
    let start = s.indexOf('{');
    while (start >= 0) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        let advanced = -1;
        for (let i = start; i < s.length; i += 1) {
            const ch = s[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (ch === '\\') {
                    escaped = true;
                    continue;
                }
                if (ch === '"')
                    inString = false;
                continue;
            }
            if (ch === '"') {
                inString = true;
                continue;
            }
            if (ch === '{')
                depth += 1;
            if (ch === '}') {
                depth -= 1;
                if (depth === 0) {
                    try {
                        out.push(JSON.parse(s.slice(start, i + 1)));
                        advanced = i + 1;
                    }
                    catch { /* not valid JSON; resume scanning from the next opening brace */ }
                    break;
                }
            }
        }
        start = s.indexOf('{', advanced >= 0 ? advanced : start + 1);
    }
    return out;
}
// Prefer an explicit Gene-shaped object: an LLM may emit reasoning/wrapper objects BEFORE the gene, and
// taking the first parseable object (the prior behavior) would lock onto the wrong one and burn an attempt.
// Falls back to the first object so a gene that omits `type` still parses (asGeneCandidate allows that). (V1 parity.)
function pickGeneObject(text) {
    const objects = findJsonObjects(text);
    const gene = objects.find((o) => isRecord(o) && o['type'] === 'Gene');
    if (gene)
        return gene;
    return objects.length > 0 ? (objects[0] ?? null) : null;
}
export function parseDistillOutput(stdout) {
    const lines = String(stdout ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
    const last = lines.at(-1);
    if (last) {
        try {
            const parsed = JSON.parse(last);
            if (isRecord(parsed) && 'is_error' in parsed) {
                if (parsed['is_error'])
                    return null;
                const result = parsed['result'];
                return typeof result === 'string' ? pickGeneObject(result) : result;
            }
            return parsed;
        }
        catch {
            return pickGeneObject(stdout);
        }
    }
    return null;
}
export function asGeneCandidate(value) {
    if (!isRecord(value))
        return null;
    if (typeof value['type'] === 'string' && value['type'] !== 'Gene')
        return null;
    return {
        ...(typeof value['id'] === 'string' ? { id: value['id'] } : {}),
        ...(typeof value['category'] === 'string' ? { category: value['category'] } : {}),
        signals_match: Array.isArray(value['signals_match']) ? value['signals_match'].map(String) : [],
        strategy: Array.isArray(value['strategy']) ? value['strategy'].map(String) : [],
        ...(typeof value['summary'] === 'string' ? { summary: value['summary'] } : {}),
        ...(Array.isArray(value['preconditions']) ? { preconditions: value['preconditions'].map(String) } : {}),
        ...(isRecord(value['constraints']) ? {
            constraints: {
                ...(typeof value['constraints']['max_files'] === 'number' ? { max_files: value['constraints']['max_files'] } : {}),
                // Only carry a NON-EMPTY forbiddenPaths through. intakeGene defaults the field with `?? DEFAULT`,
                // and nullish-coalescing does NOT replace an empty array — so an LLM-supplied `[]` would drop the
                // default `.git`/`node_modules` guard on an autonomously-stored gene. Omit it so the default kicks in. (V1 parity.)
                ...(Array.isArray(value['constraints']['forbidden_paths']) && value['constraints']['forbidden_paths'].length > 0
                    ? { forbidden_paths: value['constraints']['forbidden_paths'].map(String) } : {}),
            },
        } : {}),
        ...(Array.isArray(value['validation']) ? { validation: value['validation'].map(String) } : {}),
        // K_auto coordinates: pass through when the model supplies them. intakeGene normalizes + fills honest
        // defaults for any missing coordinate so forward genes can enter strict K_auto without inventing claims.
        ...(typeof value['model_name'] === 'string' && value['model_name'].trim() && value['model_name'].trim() !== 'unknown'
            ? { model_name: value['model_name'].trim().slice(0, 100) } : {}),
        ...(value['claims'] !== undefined ? { claims: value['claims'] } : {}),
        ...(value['scope'] !== undefined ? { scope: value['scope'] } : {}),
        ...(value['runtime_profile'] !== undefined ? { runtime_profile: value['runtime_profile'] } : {}),
        ...(value['verifier_profile'] !== undefined ? { verifier_profile: value['verifier_profile'] } : {}),
        // An LLM-distilled gene is distilled from prior capsule/session evidence (not a verified fail→pass trajectory,
        // not a human-taught gene) → `distilled` per V1 #302 classifyProvenance. intakeGene normalizes + validates it.
        generation_meta: { source: 'distilled' },
    };
}
/**
 * Stamp the model this distill spawn actually used onto the candidate when the LLM omitted it.
 * EVOLVE_DISTILL_MODEL is the runner `--model` flag and is not in detectModelName's host-CLI list
 * (that list is the node's execution model). 'unknown' is not a coordinate.
 */
export function attachDistillModelName(candidate, env) {
    const existing = typeof candidate.model_name === 'string' ? candidate.model_name.trim() : '';
    if (existing && existing !== 'unknown')
        return candidate;
    const distill = (env['EVOLVE_DISTILL_MODEL'] ?? '').trim();
    if (!distill || distill === 'unknown')
        return candidate;
    return { ...candidate, model_name: distill.slice(0, 100) };
}
export function jaccardDuplicate(candidate, existing, threshold = DEFAULT_DUP_JACCARD) {
    const a = new Set((candidate.signals_match ?? []).map((s) => String(s).toLowerCase()).filter(Boolean));
    if (a.size === 0)
        return null;
    for (const eg of existing) {
        if (eg.id && eg.id === candidate.id)
            continue;
        const b = new Set((eg.signals_match ?? []).map((s) => String(s).toLowerCase()).filter(Boolean));
        if (b.size === 0)
            continue;
        const inter = [...a].filter((s) => b.has(s)).length;
        const union = new Set([...a, ...b]).size;
        if (union > 0 && inter / union >= threshold)
            return eg.id ?? '?';
    }
    return null;
}
function isLightValidationCommand(cmd, cwd) {
    const trimmed = cmd.trim();
    if (!trimmed || HEAVY_VALIDATION_RE.test(trimmed) || verify.SHELL_METACHARS.test(trimmed))
        return false;
    const [head = '', ...args] = trimmed.split(/\s+/);
    if (!verify.isNodeExecutable(head))
        return false;
    if (verify.nodeFlagViolation(head, args))
        return false;
    const script = verify.validationScriptPath(trimmed);
    if (!script)
        return args.length === 1 && args[0] === '--version';
    if (isAbsolute(script))
        return false;
    const root = resolve(cwd);
    const resolvedScript = resolve(root, script);
    if (!existsSync(resolvedScript))
        return false;
    const relativeScript = relative(realpathSync(root), realpathSync(resolvedScript));
    if (!relativeScript || relativeScript === '..' || relativeScript.startsWith(`..${sep}`) || isAbsolute(relativeScript))
        return false;
    return true;
}
export function normalizeValidation(candidate, cwd = process.cwd()) {
    const original = candidate.validation?.map(String) ?? [];
    const dropped = [];
    const kept = [];
    for (const cmd of original) {
        // An identity check (e.g. `node --version`) is not evidence of anything: it proves the interpreter exists,
        // not that the method's claim holds. Treat it as no validation at all so a "real check + identity check"
        // pattern cannot hide a vacuous pass behind the real one. Only a check that was DROPPED counts as injected;
        // a placeholder left behind by the producer counts as "was never there".
        if (IDENTITY_VERIFIER_RE.test(cmd))
            continue;
        const keep = isLightValidationCommand(cmd, cwd);
        if (!keep) {
            dropped.push(cmd);
            continue;
        }
        kept.push(cmd);
    }
    // An empty validation list is the honest outcome when nothing runnable is left: the gene says it has no
    // executable check rather than pretending one always passes.
    const validation = kept.length > 0 ? kept : [NO_EXECUTABLE_VALIDATION];
    return { candidate: { ...candidate, validation }, dropped, injected: kept.length === 0 };
}
export async function runClaudeDistill(prompt, ctx) {
    // For Desktop, respect the same user-selected model as the conversation.
    // Without an explicit override leave model selection to Claude Code.
    const model = ctx.env['EVOLVE_DISTILL_MODEL'] ||
        (ctx.env['EVOLVER_DESKTOP_REVIEW'] === '1' ? ctx.env['ANTHROPIC_MODEL'] : 'sonnet');
    const args = [
        '-p', '--output-format', 'json',
        '--permission-mode', 'plan',
        ...(ctx.env['EVOLVER_DESKTOP_REVIEW'] === '1' ? ['--tools', '', '--strict-mcp-config', '--no-session-persistence'] : []),
        ...(model ? ['--model', model] : []),
        '--session-id', randomUUID(),
        '--max-turns', String(envInt(ctx.env, 'EVOLVE_DISTILL_MAX_TURNS', 3)),
    ];
    // Per-vendor auth scoping comes from the execution runner registry's single source of truth (claude → ANTHROPIC_/
    // CLAUDE_), so a distiller and an executor of the same vendor never diverge and one vendor's key never reaches
    // another agent. Value is byte-identical to the previous hardcoded ['ANTHROPIC_','CLAUDE_'].
    const env = exec.scrubAgentEnv(ctx.env, { allowPrefixes: exec.getRunnerSpec('claude').envAllow.prefixes });
    try {
        const r = await exec.spawnCapture('claude', args, { cwd: ctx.cwd, timeoutMs: ctx.timeoutMs, input: prompt, env });
        return { exitCode: r.code, termination: r.termination, stdout: r.stdout, stderr: r.stderr, stdoutTruncated: r.stdoutTruncated };
    }
    catch (e) {
        return { exitCode: null, stdout: '', stderr: e instanceof Error ? e.message : String(e) };
    }
}
/** Build the read-only `codex exec` argv for a distill run (pure, testable). SAFETY INVARIANT: `--sandbox read-only`
 *  is ALWAYS present — a distiller only reads the transcript (carried in the prompt) and emits a gene; it must never
 *  edit files. `--skip-git-repo-check`: the distill cwd may not be a git repo (codex exec otherwise refuses).
 *  `--output-last-message <file>`: capture ONLY the final assistant message (the gene JSON), avoiding codex's stdout
 *  preamble/token-count noise. Prompt arrives via stdin (the trailing `-`). Verified live against codex-cli 0.137.0. */
export function codexDistillArgs(cwd, lastMessageFile, model) {
    const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--cd', cwd, '--output-last-message', lastMessageFile];
    if (model)
        args.push('--model', model);
    args.push('-');
    return args;
}
/** Read Codex's final-message file without allowing that subprocess-owned file to bypass output bounds. */
export function readBoundedDistillOutputFile(path, maxBytes = exec.DEFAULT_MAX_CAPTURE_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 256)
        throw new RangeError('maxBytes must be an integer >= 256');
    const fd = openSync(path, 'r');
    try {
        const buffer = Buffer.allocUnsafe(maxBytes + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const read = readSync(fd, buffer, offset, buffer.length - offset, null);
            if (read === 0)
                break;
            offset += read;
        }
        const truncated = offset > maxBytes;
        return {
            text: truncated ? '' : buffer.subarray(0, offset).toString('utf8').trim(),
            truncated,
        };
    }
    finally {
        closeSync(fd);
    }
}
/** Distill a prompt with `codex exec` (read-only). Reads the clean final message from --output-last-message so
 *  parseDistillOutput sees a bare gene JSON; falls back to raw stdout (pickGeneObject scans it) if the file is absent.
 *  Windows: codex is a `.cmd` npm shim, so route through resolveSpawnCommand (shell-free). */
export async function runCodexDistill(prompt, ctx) {
    const env = exec.scrubAgentEnv(ctx.env, { allowPrefixes: exec.getRunnerSpec('codex').envAllow.prefixes });
    const lastMessageFile = join(tmpdir(), `evolver-codex-distill-${randomUUID()}.txt`);
    const args = codexDistillArgs(ctx.cwd, lastMessageFile, ctx.env['EVOLVE_DISTILL_MODEL']);
    // Review runs in a disposable directory. Do not index each independent
    // draft and verification as new user sessions or retain their prompts.
    if (ctx.env['EVOLVER_DESKTOP_REVIEW'] === '1')
        args.splice(1, 0, '--ephemeral');
    const resolved = exec.resolveSpawnCommand('codex', args, env);
    try {
        const r = await exec.spawnCapture(resolved.cmd, resolved.args, { cwd: ctx.cwd, timeoutMs: ctx.timeoutMs, input: prompt, env });
        let stdout = r.stdout;
        let stdoutTruncated = r.stdoutTruncated;
        try {
            const last = readBoundedDistillOutputFile(lastMessageFile);
            if (last.truncated) {
                stdout = '';
                stdoutTruncated = true;
            }
            else if (last.text) {
                stdout = last.text;
                stdoutTruncated = false;
            }
        }
        catch { /* file absent (codex failed early) → keep raw stdout for pickGeneObject */ }
        return { exitCode: r.code, termination: r.termination, stdout, stderr: r.stderr, stdoutTruncated };
    }
    catch (e) {
        return { exitCode: null, stdout: '', stderr: e instanceof Error ? e.message : String(e) };
    }
    finally {
        try {
            rmSync(lastMessageFile, { force: true });
        }
        catch { /* best-effort temp cleanup */ }
    }
}
const DISTILL_RUNNERS = { claude: runClaudeDistill, codex: runCodexDistill };
/** Pick the distill runner from EVOLVE_DISTILL_PROVIDER. Unknown/unset → claude (cursor is never a distill provider). */
export function resolveDistillRunner(env) {
    const raw = String(env['EVOLVE_DISTILL_PROVIDER'] ?? '').trim().toLowerCase();
    const provider = Object.prototype.hasOwnProperty.call(DISTILL_RUNNERS, raw) ? raw : 'claude';
    return DISTILL_RUNNERS[provider];
}
async function emitDistilledEventIfAbsent(ingestor, gene, dataHash, capsuleCount) {
    if (!ingestor)
        return;
    const assetId = gene.asset_id;
    const exists = ingestor.readAll().some((event) => {
        const payload = event.payload;
        return event.type === 'gene.distilled' && payload?.['assetId'] === assetId && payload?.['source'] === 'auto-distill-llm';
    });
    if (exists)
        return;
    await ingestor.ingest({
        type: 'gene.distilled',
        payload: {
            geneId: gene['id'],
            assetId,
            source: 'auto-distill-llm',
            dataHash,
            capsuleCount,
        },
        human: { title: `LLM auto-distilled gene ${String(gene['id'] ?? assetId)}`, severity: 'info' },
        actor: { kind: 'machine', id: 'auto-distill-llm' },
    });
}
export async function autoDistillLlm(options) {
    const env = options.env ?? process.env;
    const mode = resolveMode(env, options.mode);
    if (mode === 'off')
        return { ok: false, mode, reason: 'disabled' };
    const cwd = options.cwd ?? process.cwd();
    const now = options.now?.() ?? Date.now();
    const statePath = options.statePath ?? autoDistillLlmStatePath();
    const requestedMax = Math.trunc(options.maxCapsules ?? 0);
    const maxCapsules = Number.isFinite(requestedMax) && requestedMax > 0
        ? requestedMax : envInt(env, 'EVOLVER_AUTO_DISTILL_LLM_MAX_CAPSULES', DEFAULT_MAX_CAPSULES);
    const minCapsules = options.minCapsules ?? envInt(env, 'EVOLVER_AUTO_DISTILL_LLM_MIN_CAPSULES', DEFAULT_MIN_CAPSULES);
    const minSuccessScore = envFloat(env, 'EVOLVER_AUTO_DISTILL_LLM_MIN_SUCCESS_SCORE', DEFAULT_MIN_SUCCESS_SCORE);
    const input = await collectDistillInput(options.store, maxCapsules, minSuccessScore);
    if (input.successCapsules.length < minCapsules)
        return { ok: false, mode, reason: 'insufficient_data', dataHash: input.dataHash };
    let state;
    try {
        state = readState(statePath);
    }
    catch {
        return { ok: false, mode, reason: 'state_read_failed', dataHash: input.dataHash };
    }
    const cooldownMs = envInt(env, 'EVOLVER_AUTO_DISTILL_LLM_COOLDOWN_MS', DEFAULT_COOLDOWN_MS);
    const maxAttempts = envInt(env, 'EVOLVER_AUTO_DISTILL_LLM_MAX_ATTEMPTS', DEFAULT_MAX_ATTEMPTS);
    const decision = p3Decide(mode, state.p3_llm.by_hash[input.dataHash], now, { cooldownMs, maxAttempts });
    if (decision !== 'spawn')
        return { ok: false, mode, reason: decision, dataHash: input.dataHash };
    const hashCap = envInt(env, 'EVOLVER_AUTO_DISTILL_LLM_HASH_CAP', DEFAULT_HASH_CAP);
    if (!patchState(statePath, input.dataHash, { last_attempt_at: new Date(now).toISOString() }, hashCap)) {
        return { ok: false, mode, reason: 'state_write_failed', dataHash: input.dataHash };
    }
    const runner = options.runner ?? resolveDistillRunner(env);
    const timeoutMs = envInt(env, 'EVOLVE_DISTILL_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
    // LLM prompt 属于外部输出边界。先对脱敏前的同构内容执行反向环境变量扫描，
    // 避免高熵模式先替换秘密后让泄漏检查误判为安全；该阻断不计入确定性失败次数。
    if (hub.detectEnvValueLeaks(buildDistillPrompt(input, false), env).length > 0) {
        return { ok: false, mode, reason: 'prompt_env_leak_blocked', dataHash: input.dataHash };
    }
    const prompt = buildDistillPrompt(input);
    const llm = await runner(prompt, { cwd, timeoutMs, env });
    if (llm.exitCode !== 0) {
        // V1 parity: a PROCESS-level claude failure — spawn error/ENOENT or timeout→SIGKILL (exitCode === null), OR a
        // non-null nonzero exit code — is TRANSIENT and must NOT count toward failed_attempts. Only a usable-but-bad
        // RESULT (is_error / no-gene / validation / near-duplicate / light-validation, below) is deterministic and
        // bumps toward failed_exhausted. V1 buckets a raw nonzero exit with spawn-error/timeout and keeps retrying it;
        // bumping here would let an environmental hiccup (e.g. a rate-limit surfacing as exit 1 rather than null)
        // permanently exhaust this data hash after MAX_ATTEMPTS — the exact silent stall this exemption prevents.
        return { ok: false, mode, reason: llm.exitCode === null ? 'claude_spawn_error' : 'claude_nonzero_exit', dataHash: input.dataHash };
    }
    if (llm.stdoutTruncated) {
        return { ok: false, mode, reason: 'llm_output_truncated', dataHash: input.dataHash };
    }
    const raw = parseDistillOutput(llm.stdout);
    const candidate0 = asGeneCandidate(raw);
    if (!candidate0) {
        patchState(statePath, input.dataHash, { failed_attempts_inc: true }, hashCap);
        return { ok: false, mode, reason: 'no_gene_in_response', dataHash: input.dataHash };
    }
    const existing = existingGeneRefs(input.existingGenes);
    // Resolve hard scope facets against the observed vocabulary BEFORE dedup/intake, so a near-miss facet
    // (`required:v2` for a store that declares `rounding-v2`) becomes eligible instead of silently unmatched.
    const scoped = resolveCandidateScopeFacets(candidate0, input.existingGenes);
    if (scoped.rewrites.length > 0) {
        console.warn(`[AutoDistill] resolved scope facet(s) against store vocabulary: ${scoped.rewrites.map((r) => `${r.from} -> ${r.to}`).join(', ')}`);
    }
    const normalized = attachDistillModelName(normalizeValidation(scoped.candidate, cwd).candidate, env);
    const duplicate = jaccardDuplicate(normalized, existing, envFloat(env, 'EVOLVER_AUTO_DISTILL_LLM_DUP_JACCARD', DEFAULT_DUP_JACCARD));
    if (duplicate) {
        patchState(statePath, input.dataHash, { failed_attempts_inc: true }, hashCap);
        return { ok: false, mode, reason: 'near_duplicate', dataHash: input.dataHash };
    }
    const intake = algo.intakeGene(normalized, existing, { env });
    if (!intake.ok || !intake.gene) {
        patchState(statePath, input.dataHash, { failed_attempts_inc: true }, hashCap);
        return { ok: false, mode, reason: 'validation_failed', dataHash: input.dataHash };
    }
    // A gene that has no executable check must not pass through a trivially-passing placeholder. Skip it as
    // "no executable validation" without bumping failed_attempts: the model produced a usable lesson but nothing
    // runnable, so the same data may be distilled again, after the cooldown rather than on every idle beat.
    if (intake.gene.validation.length === 1 && intake.gene.validation[0] === NO_EXECUTABLE_VALIDATION) {
        patchState(statePath, input.dataHash, { unverified_at: new Date(now).toISOString() }, hashCap);
        return { ok: false, mode, reason: 'no_executable_validation', dataHash: input.dataHash };
    }
    const validation = await runRequiredSandboxedValidation(intake.gene.validation, cwd, {
        timeoutMs: options.validationTimeoutMs ?? envInt(env, 'EVOLVE_DISTILL_VALIDATION_TIMEOUT_MS', DEFAULT_VALIDATION_TIMEOUT_MS),
    });
    if (!validation.passed) {
        patchState(statePath, input.dataHash, { failed_attempts_inc: true }, hashCap);
        return { ok: false, mode, reason: 'light_validation_failed', dataHash: input.dataHash };
    }
    if (mode === 'shadow') {
        patchState(statePath, input.dataHash, { shadowed_at: new Date(now).toISOString() }, hashCap);
        return { ok: false, mode, reason: 'shadow_logged', dataHash: input.dataHash, candidate: normalized };
    }
    const gene = intake.gene;
    await emitDistilledEventIfAbsent(options.ingestor, gene, input.dataHash, input.successCapsules.length);
    options.review?.quarantineIfAbsent(gene.asset_id, 'LLM auto-distilled — review before use');
    const put = await options.store.put(gene);
    const stateWritten = patchState(statePath, input.dataHash, { enforced_at: new Date(now).toISOString(), enforced_gene_id: String(gene['id'] ?? '') }, hashCap);
    if (!stateWritten)
        return { ok: false, mode, reason: 'state_write_failed_after_store', dataHash: input.dataHash };
    return { ok: true, mode, gene, dataHash: input.dataHash, stored: put.stored };
}
export function resolveAutoDistillLlm(env, opts) {
    const mode = resolveMode(env);
    if (mode === 'off')
        return { enabled: false, mode, reason: 'off', tick: async () => ({ ok: false, mode, reason: 'disabled' }) };
    return { enabled: true, mode, tick: () => autoDistillLlm({ ...opts, env, mode }) };
}