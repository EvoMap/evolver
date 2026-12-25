import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const PROTOCOL_VERSION = 1;
const INTERNAL_WORKER_ARG = '--internal-desktop-sandbox-worker';
const MAX_REQUEST_BYTES = 64 * 1024;
function validExample(item) {
    if (!item || typeof item !== 'object')
        return false;
    const { input, expected } = item;
    let inputSize;
    try {
        inputSize = JSON.stringify(input).length;
    }
    catch {
        return false;
    }
    return input !== undefined && inputSize <= 2048 &&
        (typeof expected === 'boolean' || Number.isFinite(expected) ||
            (typeof expected === 'string' && expected.length <= 256));
}
function validRequest(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const record = value;
    const keys = Object.keys(record).sort();
    return keys.length === 4 && keys[0] === 'cases' && keys[1] === 'requestId' && keys[2] === 'source' && keys[3] === 'version'
        && record['version'] === PROTOCOL_VERSION && typeof record['requestId'] === 'string' && /^[0-9a-f-]{36}$/i.test(record['requestId']);
}
function matches(engine, source, example) {
    const runtime = engine.newRuntime();
    try {
        runtime.setMemoryLimit(4 * 1024 * 1024);
        runtime.setMaxStackSize(128 * 1024);
        const deadline = performance.now() + 200;
        let interrupts = 0;
        runtime.setInterruptHandler(() => ++interrupts > 256 || performance.now() > deadline);
        const vm = runtime.newContext();
        try {
            const result = vm.evalCode('"use strict";\n(' + source + '\n)(' + JSON.stringify(example.input) + ')', 'method.js', { type: 'global' });
            if (result.error) {
                result.error.dispose();
                return false;
            }
            return result.value.consume(value => vm.typeof(value) === typeof example.expected && vm.dump(value) === example.expected);
        }
        finally {
            vm.dispose();
        }
    }
    finally {
        runtime.dispose();
    }
}
export async function evaluateDesktopCheck(source, cases) {
    if (typeof source !== 'string' || source.length > 4096 || !Array.isArray(cases) ||
        cases.length !== 2 || !cases.every(validExample))
        return 'cases_invalid';
    try {
        if (JSON.stringify(cases[0].input) === JSON.stringify(cases[1].input) ||
            cases[0].expected === cases[1].expected)
            return 'cases_invalid';
        const engine = await newQuickJSWASMModuleFromVariant(variant.default ?? variant);
        if (!matches(engine, source, cases[0]))
            return 'example_failed';
        return matches(engine, source, cases[1]) ? 'passed' : 'boundary_failed';
    }
    catch {
        return 'sandbox_error';
    }
}
function write(value) {
    process.stdout.write(JSON.stringify(value) + '\n');
}
export async function runDesktopSandboxWorker() {
    let bytes = 0;
    const chunks = [];
    try {
        for await (const part of process.stdin) {
            const chunk = Buffer.from(part);
            bytes += chunk.length;
            if (bytes > MAX_REQUEST_BYTES)
                throw Error('request_too_large');
            chunks.push(chunk);
        }
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!validRequest(value))
            throw Error('invalid_request');
        const result = await evaluateDesktopCheck(value.source, value.cases);
        write({ version: PROTOCOL_VERSION, requestId: value.requestId, ok: true, result });
        return 0;
    }
    catch {
        write({ version: PROTOCOL_VERSION, requestId: '', ok: false, error: 'invalid_request' });
        return 1;
    }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]) && process.argv[2] !== INTERNAL_WORKER_ARG) {
    runDesktopSandboxWorker().then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
}