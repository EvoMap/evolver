import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lifecyclePaths, startLifecycle, stopLifecycle } from './lifecycle.js';
export function canonicalizeHubUrl(raw) {
    const url = new URL(raw);
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80'))
        url.port = '';
    return url.toString().replace(/\/+$/, '');
}
export function isJsonContentType(contentType) {
    return !contentType || contentType.toLowerCase().includes('json');
}
function linkAbortSignal(outer, controller) {
    if (!outer)
        return () => { };
    if (outer.aborted) {
        controller.abort(outer.reason);
        return () => { };
    }
    const onAbort = () => { controller.abort(outer.reason); };
    outer.addEventListener('abort', onAbort, { once: true });
    return () => { outer.removeEventListener('abort', onAbort); };
}
export async function fetchJsonSafe(fetchFn, url, init = {}, timeoutMs = 10_000) {
    const controller = new AbortController();
    const unlink = linkAbortSignal(init.signal, controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    let text;
    try {
        res = await fetchFn(url, { ...init, redirect: 'manual', signal: controller.signal });
        text = await res.text();
    }
    catch (err) {
        return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
    finally {
        clearTimeout(timer);
        unlink();
    }
    if (res.status >= 300 && res.status < 400)
        return { ok: false, status: res.status, error: `unexpected redirect response (HTTP ${res.status})` };
    const contentType = res.headers.get('content-type');
    if (!isJsonContentType(contentType)) {
        return { ok: false, status: res.status, error: `non-JSON response (${contentType ?? 'unknown'}): ${text.replace(/\s+/g, ' ').slice(0, 120)}` };
    }
    try {
        const parsed = text.trim() ? JSON.parse(text) : {};
        const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        return { ok: true, status: res.status, body };
    }
    catch (err) {
        return { ok: false, status: res.status, error: `invalid JSON response: ${err instanceof Error ? err.message : String(err)}` };
    }
}
function resolveProxySettingsFile(env, homeDir) {
    const explicit = env['EVOLVER_PROXY_SETTINGS_FILE']?.trim();
    if (explicit)
        return explicit;
    const settingsDir = env['EVOLVER_SETTINGS_DIR']?.trim() || join(env['HOME']?.trim() || homeDir, '.evolver');
    return join(settingsDir, 'settings.json');
}
function readProxySettings(rt) {
    if (!rt.exists(rt.settingsPath))
        return undefined;
    try {
        const parsed = JSON.parse(rt.readFile(rt.settingsPath));
        const proxy = parsed['proxy'];
        if (!proxy || typeof proxy !== 'object' || Array.isArray(proxy))
            return undefined;
        const rec = proxy;
        const url = typeof rec['url'] === 'string' ? rec['url'].trim().replace(/\/+$/, '') : '';
        const token = typeof rec['token'] === 'string' ? rec['token'].trim() : '';
        if (!url || !token)
            return undefined;
        return {
            url, token,
            ...(typeof rec['pid'] === 'number' ? { pid: rec['pid'] } : {}),
            ...(typeof rec['started_at'] === 'string' ? { startedAt: rec['started_at'] } : {}),
        };
    }
    catch {
        return undefined;
    }
}
async function fetchProxyStatus(fetchFn, settings) {
    const res = await fetchJsonSafe(fetchFn, `${settings.url}/proxy/status`, { method: 'GET', headers: { Authorization: `Bearer ${settings.token}` } }, 1_500);
    return res.ok && res.status === 200 ? res.body : undefined;
}
export async function readRunningProxyHubSource(opts) {
    const rt = buildRestartRuntime(opts);
    const settings = readProxySettings(rt);
    if (!settings)
        return undefined;
    const status = await fetchProxyStatus(rt.fetchFn, settings);
    return status?.running ? status.hub_source : undefined;
}
function defaultSleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function isNewProxyInstance(before, curSettings, curStatus) {
    const curPid = curStatus.health?.pid ?? curSettings.pid;
    if (before.pid && curPid && curPid !== before.pid)
        return true;
    if (before.startedAt && curSettings.startedAt && curSettings.startedAt !== before.startedAt)
        return true;
    return !before.pid && !before.startedAt;
}
function matchesTargetHub(status, target) {
    if (target.expectedHubUrl) {
        if (!status.hub_url)
            return false;
        try {
            return canonicalizeHubUrl(status.hub_url) === canonicalizeHubUrl(target.expectedHubUrl);
        }
        catch {
            return status.hub_url === target.expectedHubUrl;
        }
    }
    return target.expectExitPhub ? status.hub_source !== 'phub_active' : true;
}
function isPidAlive(pid) {
    if (!pid || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err.code === 'EPERM';
    }
}
function isLifecycleOwnedPid(rt, pid) {
    if (!pid)
        return false;
    const pidFile = lifecyclePaths(rt.env).pidFile;
    if (!rt.exists(pidFile))
        return false;
    try {
        const raw = rt.readFile(pidFile).trim();
        if (raw.startsWith('{')) {
            const rec = JSON.parse(raw);
            return rec['owner'] === 'evolver-lifecycle' && rec['pid'] === pid;
        }
        return Number.parseInt(raw, 10) === pid;
    }
    catch {
        return false;
    }
}
async function waitForRespawnOrExit(rt, before, opts) {
    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
        await rt.sleep(200);
        const curSettings = readProxySettings(rt);
        const curStatus = curSettings ? await fetchProxyStatus(rt.fetchFn, curSettings) : undefined;
        if (curSettings && curStatus?.running && isNewProxyInstance(before, curSettings, curStatus))
            return 'respawned';
        if (opts.stopWhenOldExits && before.pid && !isPidAlive(before.pid))
            return 'old_exited';
    }
    return 'timeout';
}
async function restartViaLifecycleFallback(rt, proxyUrl) {
    const paths = lifecyclePaths(rt.env);
    const stopped = stopLifecycle(paths);
    if (stopped.reason === 'proxy_not_started_by_lifecycle') {
        return { ok: false, proxyUrl, error: 'running proxy does not support POST /proxy/restart and is externally managed; restart it manually' };
    }
    await startLifecycle(paths, { ...rt.env });
    return { ok: true, action: 'lifecycle_restart' };
}
async function triggerRestartOrStart(rt, beforeSettings, beforeStatus, before) {
    const paths = lifecyclePaths(rt.env);
    if (!beforeSettings || !beforeStatus?.running) {
        const started = await startLifecycle(paths, { ...rt.env });
        if (started.status === 'not_owned')
            return { ok: false, error: `proxy pid ${started.pid ?? 'unknown'} is externally managed and unreachable` };
        return { ok: true, action: 'lifecycle_start' };
    }
    const lifecycleOwned = isLifecycleOwnedPid(rt, before.pid);
    const restartRes = await fetchJsonSafe(rt.fetchFn, `${beforeSettings.url}/proxy/restart`, { method: 'POST', headers: { Authorization: `Bearer ${beforeSettings.token}` } }, 2_000);
    if (!restartRes.ok || (restartRes.status !== 202 && restartRes.status !== 200))
        return restartViaLifecycleFallback(rt, beforeSettings.url);
    const waited = await waitForRespawnOrExit(rt, before, { timeoutMs: lifecycleOwned ? 6_000 : 12_000, stopWhenOldExits: lifecycleOwned });
    if (waited === 'respawned')
        return { ok: true, action: 'ipc_restart' };
    if (!lifecycleOwned) {
        return { ok: false, proxyUrl: beforeSettings.url, error: 'externally managed proxy did not respawn within 12s after restart; check launchd/systemd or restart it manually' };
    }
    if (before.pid && isPidAlive(before.pid))
        stopLifecycle(paths);
    const started = await startLifecycle(paths, { ...rt.env });
    return { ok: true, action: started.status === 'started' ? 'lifecycle_restart' : 'ipc_restart' };
}
function buildSuccessOutcome(action, settings, status) {
    return {
        ok: true, action, proxyUrl: settings.url,
        ...(status.health?.pid !== undefined ? { pid: status.health.pid } : {}),
        ...(status.hub_url ? { hubUrl: status.hub_url } : {}), ...(status.hub_source ? { hubSource: status.hub_source } : {}),
        nodeId: status.node_id ?? null, hubAuthStatus: status.hub_auth_status ?? null, lastSyncError: status.last_sync_error ?? null,
    };
}
function buildFailureOutcome(error, lastSettings, lastStatus) {
    return {
        ok: false, action: 'failed',
        ...(lastSettings ? { proxyUrl: lastSettings.url } : {}),
        ...(lastStatus?.hub_url ? { hubUrl: lastStatus.hub_url } : {}), ...(lastStatus?.hub_source ? { hubSource: lastStatus.hub_source } : {}),
        ...(lastStatus ? { hubAuthStatus: lastStatus.hub_auth_status ?? null, lastSyncError: lastStatus.last_sync_error ?? null } : {}),
        error,
    };
}
function evaluateReadyStatus(action, settings, status, target) {
    if (target.expectedHubUrl && status.hub_auth_status === 'error') {
        const detail = status.last_sync_error ?? 'hub authentication failed';
        return buildFailureOutcome(`proxy restarted on ${target.expectedHubUrl} but Hub auth failed: ${detail}`, settings, status);
    }
    return buildSuccessOutcome(action, settings, status);
}
function isReadyCandidate(before, settings, status, target, deadline) {
    if (!settings || !status?.running)
        return false;
    if (!isNewProxyInstance(before, settings, status) || !matchesTargetHub(status, target))
        return false;
    return Boolean(status.hub_auth_status || status.last_sync_error || Date.now() + 2_000 >= deadline);
}
async function pollUntilProxyReady(rt, action, before, target) {
    const deadline = Date.now() + 10_000;
    let lastSettings;
    let lastStatus;
    while (Date.now() < deadline) {
        lastSettings = readProxySettings(rt);
        lastStatus = lastSettings ? await fetchProxyStatus(rt.fetchFn, lastSettings) : undefined;
        if (isReadyCandidate(before, lastSettings, lastStatus, target, deadline)) {
            return evaluateReadyStatus(action, lastSettings, lastStatus, target);
        }
        await rt.sleep(250);
    }
    const err = lastStatus?.running
        ? `proxy restarted on unexpected hub (${lastStatus.hub_url ?? 'unknown'}, source=${lastStatus.hub_source ?? 'unknown'})`
        : 'proxy did not become healthy within 10s after restart';
    return buildFailureOutcome(err, lastSettings, lastStatus);
}
function buildRestartRuntime(opts) {
    return {
        env: opts.env, settingsPath: resolveProxySettingsFile(opts.env, opts.homeDir ?? homedir()),
        exists: opts.exists ?? existsSync, readFile: opts.readFile ?? ((p) => readFileSync(p, 'utf8')),
        fetchFn: opts.fetchFn ?? globalThis.fetch, sleep: opts.sleep ?? defaultSleep,
    };
}
export async function restartProxyAndVerify(opts) {
    const rt = buildRestartRuntime(opts);
    const beforeSettings = readProxySettings(rt);
    const beforeStatus = beforeSettings ? await fetchProxyStatus(rt.fetchFn, beforeSettings) : undefined;
    const pid = beforeStatus?.health?.pid ?? beforeSettings?.pid;
    const before = { ...(pid !== undefined ? { pid } : {}), ...(beforeSettings?.startedAt !== undefined ? { startedAt: beforeSettings.startedAt } : {}) };
    const trigger = await triggerRestartOrStart(rt, beforeSettings, beforeStatus, before);
    if (!trigger.ok)
        return { ok: false, action: 'failed', ...(trigger.proxyUrl ? { proxyUrl: trigger.proxyUrl } : {}), error: trigger.error };
    return pollUntilProxyReady(rt, trigger.action, before, {
        ...(opts.expectedHubUrl !== undefined ? { expectedHubUrl: opts.expectedHubUrl } : {}),
        ...(opts.expectExitPhub !== undefined ? { expectExitPhub: opts.expectExitPhub } : {}),
    });
}