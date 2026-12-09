import { isDeepStrictEqual } from 'node:util';
import { assetstore, exec } from '@evomap/evolver-core';
import { loadEnvFileFromEnv, proxyClientFromEnv } from '@evomap/evolver-mcp';
import { readJsonRequest } from './jsonCommand.js';
const USAGE = 'Usage: evolver asset-decide --stdin (version 1 JSON advisory decision)\n';
const MAX_INPUT_BYTES = 128 * 1024;
const RECALL_TIMEOUT_MS = 5_000;
const MODEL_TIMEOUT_MS = 120_000;
function record(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function boundedNumber(value, min, max) {
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function modelOptionsOf(value) {
    if (value === undefined)
        return {};
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('invalid model_options');
    const { seed, temperature, max_output_tokens: max } = record(value);
    const options = {};
    if (seed !== undefined) {
        if (!boundedNumber(seed, 0, 2_147_483_647) || !Number.isInteger(seed))
            throw new Error('invalid seed');
        options.seed = seed;
    }
    if (temperature !== undefined) {
        if (!boundedNumber(temperature, 0, 2))
            throw new Error('invalid temperature');
        options.temperature = temperature;
    }
    if (max !== undefined) {
        if (!boundedNumber(max, 16, 4096) || !Number.isInteger(max))
            throw new Error('invalid max_output_tokens');
        options.maxOutputTokens = max;
    }
    return options;
}
function verificationOf(value, expected) {
    const body = record(value);
    // The daemon's receipt is emitted only for a final, hash-verified local Gene.
    if (body['review_status'] === 'unavailable' || record(body['local_recall'])['error']
        || !isDeepStrictEqual(body['decision_verification'], expected))
        return undefined;
    const assets = body['assets'];
    if (!Array.isArray(assets))
        return undefined;
    const matches = assets.map(record).filter((asset) => asset['type'] === 'Gene'
        && asset['asset_id'] === expected.gene_asset_id && record(asset['recall'])['source'] === 'local');
    if (matches.length !== 1)
        return undefined;
    const trial = record(matches[0]?.['recall'])['trial'];
    return trial === undefined || trial === false ? expected : undefined;
}
async function fetchVerification(request, env, recall) {
    const evidence = request['decision_evidence'];
    const expected = assetstore.evaluateRecallDecision(evidence);
    // With no admissible snapshot there is no proof to request.
    if (!expected)
        return undefined;
    try {
        const signal = AbortSignal.timeout(RECALL_TIMEOUT_MS);
        const project = request['project_dir'];
        const payload = { text: request['text'], decision_evidence: evidence, ...(project === undefined ? {} : { project_dir: project }) };
        const client = recall ? undefined : proxyClientFromEnv(env);
        const response = recall ? await recall(payload, signal) : await client?.call('POST', '/asset/fetch', {
            ...payload, expected_hub_mode: env['EVOMAP_HUB_MODE']?.trim().toLowerCase() || 'public',
        }, { signal });
        return verificationOf(response, expected);
    }
    catch {
        // A missing, unavailable or old Proxy cannot authorize skipping the model.
        return undefined;
    }
}
async function readDecisionInput(io) {
    const request = await readJsonRequest(MAX_INPUT_BYTES, io);
    const text = request['text'];
    if (request['version'] !== 1 || typeof text !== 'string' || !text.trim())
        throw new Error('invalid request');
    const project = request['project_dir'];
    if (project !== undefined && (typeof project !== 'string' || !project.trim() || project.includes('\0')))
        throw new Error('invalid project_dir');
    return { request, text, options: modelOptionsOf(request['model_options']) };
}
async function decide(input, env, deps) {
    const { request, text, options } = input;
    const verified = await fetchVerification(request, env, deps.recall);
    if (verified) {
        return {
            source: 'verification', answer: JSON.stringify(verified.decision),
            usage: { input_tokens: 0, output_tokens: 0 }, decision_verification: verified,
        };
    }
    const signal = AbortSignal.timeout(MODEL_TIMEOUT_MS);
    const result = deps.infer ? await deps.infer(text, options, signal)
        : await exec.completeAdvisoryText(exec.readLlmRunnerConfig(env), text, { ...options, signal });
    return { source: 'model', ...result };
}
export async function runAssetDecision(argv, deps = {}) {
    const stdout = deps.stdout ?? ((text) => { process.stdout.write(text); });
    const stderr = deps.stderr ?? ((text) => { process.stderr.write(text); });
    if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
        stdout(USAGE);
        return 0;
    }
    if (argv.length !== 1 || argv[0] !== '--stdin' || (!deps.stdin && process.stdin.isTTY)) {
        stderr(USAGE);
        return 2;
    }
    const input = await readDecisionInput(deps).catch(() => undefined);
    if (!input) {
        stderr('[asset-decide] expected a bounded version 1 JSON request with non-empty text and valid model_options\n');
        return 2;
    }
    const env = deps.env ?? process.env;
    if (loadEnvFileFromEnv(env).error) {
        stderr('[asset-decide] failed to load EVOLVER_ENV_FILE\n');
        return 1;
    }
    try {
        stdout(JSON.stringify(await decide(input, env, deps)) + '\n');
        return 0;
    }
    catch {
        stderr('[asset-decide] model decision unavailable; check EVOLVER_LLM_* configuration, credentials and provider\n');
        return 1;
    }
}