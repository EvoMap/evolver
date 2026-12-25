import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
const PROTOCOL_VERSION = 1;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024;
const WORKER_TIMEOUT_MS = 2_000;
const WORKER_ARG = '--internal-desktop-sandbox-worker';
const DEFAULT_WORKER_PATH = process.versions.bun ? process.execPath : fileURLToPath(new URL('./desktopSandboxWorker.js', import.meta.url));
const MINIMAL_ENV_KEYS = ['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP'];
function workerEnvironment() {
    return Object.fromEntries(MINIMAL_ENV_KEYS.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}
function validResponse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const record = value;
    const keys = Object.keys(record).sort().join(',');
    if (record['version'] !== PROTOCOL_VERSION || typeof record['requestId'] !== 'string')
        return false;
    if (record['ok'] === true)
        return keys === 'ok,requestId,result,version' &&
            ['cases_invalid', 'example_failed', 'boundary_failed', 'sandbox_error', 'passed'].includes(record['result']);
    return keys === 'error,ok,requestId,version' && record['error'] === 'invalid_request';
}
function responseFromOutput(stdout, requestId) {
    const lines = stdout.split('\n');
    if (lines.length !== 2 || !lines[0] || lines[1] !== '')
        return undefined;
    try {
        const value = JSON.parse(lines[0]);
        return validResponse(value) && value.requestId === requestId ? value : undefined;
    }
    catch {
        return undefined;
    }
}
function launchWorker(workerPath, request, requestId, kind = 'node-file') {
    return new Promise((resolve) => {
        let settled = false;
        let stdout = '';
        const isBinary = kind === 'embedded-binary';
        let child;
        try {
            child = spawn(process.execPath, isBinary ? [WORKER_ARG] : [workerPath], {
                stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: workerEnvironment(),
            });
        }
        catch {
            resolve({ version: PROTOCOL_VERSION, requestId, ok: true, result: 'sandbox_error' });
            return;
        }
        function settle(response) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(response ?? { version: PROTOCOL_VERSION, requestId, ok: true, result: 'sandbox_error' });
        }
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            settle(undefined);
        }, WORKER_TIMEOUT_MS);
        child.on('error', () => settle(undefined));
        child.stdout.on('data', chunk => {
            stdout += Buffer.from(chunk).toString('utf8');
            if (Buffer.byteLength(stdout) > MAX_RESPONSE_BYTES) {
                child.kill('SIGKILL');
                settle(undefined);
            }
        });
        child.stdin.on('error', () => settle(undefined));
        child.on('close', code => {
            if (code !== 0 || settled) {
                settle(undefined);
                return;
            }
            settle(responseFromOutput(stdout, requestId));
        });
        try {
            if (Buffer.byteLength(request) > MAX_REQUEST_BYTES) {
                child.kill('SIGKILL');
                settle(undefined);
                return;
            }
            child.stdin.end(request);
        }
        catch {
            settle(undefined);
        }
    });
}
export function createDesktopCheck(workerPath = DEFAULT_WORKER_PATH, launch = undefined, kind = process.versions.bun ? 'embedded-binary' : 'node-file') {
    const run = launch ?? launchWorker;
    return async (source, cases) => {
        const requestId = randomUUID();
        let request;
        try {
            request = JSON.stringify({ version: PROTOCOL_VERSION, requestId, source, cases });
            if (request === undefined)
                return 'sandbox_error';
        }
        catch {
            return 'sandbox_error';
        }
        let response;
        try {
            response = await run(workerPath, request, requestId, kind);
        }
        catch {
            return 'sandbox_error';
        }
        return response.ok ? response.result : 'sandbox_error';
    };
}
export const desktopCheck = createDesktopCheck();