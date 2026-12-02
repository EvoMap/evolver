import { SELF_UPDATE_FAILURE_CODES, SelfUpdateFailureError, selfUpdateFailure } from './failureCodes.js';
const RELEASE_IDLE_TIMEOUT_MS = 60_000;
export const RELEASE_TRANSFER_CEILING_MS = 20 * 60_000;
export async function fetchReleaseText(url, fetchFn, maxBytes) {
    const bytes = await fetchReleaseBody(url, fetchFn, maxBytes, 'text');
    return Buffer.from(bytes).toString('utf8');
}
export function fetchReleaseBytes(url, fetchFn, maxBytes) {
    return fetchReleaseBody(url, fetchFn, maxBytes, 'arrayBuffer');
}
async function fetchReleaseBody(url, fetchFn, maxBytes, kind) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const watchdog = startTransferWatchdog(url, abort);
    try {
        const response = await watchdog.guard(fetchFn(url, { signal: controller.signal }));
        if (!response.ok) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DEGIT_FAILED, `release_fetch_failed:${response.status}:${url}`);
        }
        watchdog.progressed();
        return await readBodyOrClassify(response, maxBytes, kind, watchdog, abort);
    }
    finally {
        watchdog.stop();
    }
}
async function readBodyOrClassify(response, maxBytes, kind, watchdog, abort) {
    try {
        return await readBytesWithLimit(response, maxBytes, watchdog, abort);
    }
    catch (err) {
        if (err instanceof SelfUpdateFailureError && err.failureCode === SELF_UPDATE_FAILURE_CODES.DEGIT_TIMEOUT)
            throw err;
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, `release_body_read_failed:${kind}:${errorDetail(err)}`, { cause: err });
    }
}
async function readBytesWithLimit(response, maxBytes, watchdog, abort) {
    if (!response.body) {
        const arr = await watchdog.guard(response.arrayBuffer());
        if (arr.byteLength > maxBytes)
            throw bodyTooLarge(arr.byteLength, maxBytes);
        return arr;
    }
    const declaredBytes = parseContentLength(response.headers.get('content-length'));
    if (declaredBytes !== undefined && declaredBytes > maxBytes) {
        abort();
        await response.body.cancel().catch(() => { });
        throw bodyTooLarge(declaredBytes, maxBytes);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
        for (;;) {
            const { done, value } = await watchdog.guard(reader.read());
            if (done)
                break;
            if (!value)
                continue;
            watchdog.progressed();
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
                abort();
                await reader.cancel().catch(() => { });
                throw bodyTooLarge(totalBytes, maxBytes);
            }
            chunks.push(value);
        }
    }
    finally {
        reader.releaseLock();
    }
    const out = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out.buffer;
}
function startTransferWatchdog(url, abort) {
    let rejectExpired;
    const expired = new Promise((_, reject) => { rejectExpired = reject; });
    expired.catch(() => { });
    const expire = (detail) => () => {
        abort();
        rejectExpired(selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DEGIT_TIMEOUT, `${detail}:${url}`));
    };
    const ceiling = unrefTimer(setTimeout(expire('release_transfer_ceiling'), RELEASE_TRANSFER_CEILING_MS));
    let idle = unrefTimer(setTimeout(expire('release_idle_timeout'), RELEASE_IDLE_TIMEOUT_MS));
    return {
        guard: (operation) => Promise.race([operation, expired]),
        progressed: () => {
            clearTimeout(idle);
            idle = unrefTimer(setTimeout(expire('release_idle_timeout'), RELEASE_IDLE_TIMEOUT_MS));
        },
        stop: () => {
            clearTimeout(idle);
            clearTimeout(ceiling);
        },
    };
}
function bodyTooLarge(bytes, maxBytes) {
    return selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, `release_body_too_large:${bytes} > ${maxBytes}`);
}
function parseContentLength(raw) {
    const trimmed = raw?.trim();
    if (!trimmed || !/^\d+$/.test(trimmed))
        return undefined;
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed))
        return Number.POSITIVE_INFINITY;
    return parsed;
}
function unrefTimer(timeoutId) {
    if (typeof timeoutId === 'object' && 'unref' in timeoutId && typeof timeoutId.unref === 'function')
        timeoutId.unref();
    return timeoutId;
}
function errorDetail(err) {
    return err instanceof Error ? err.message : String(err);
}