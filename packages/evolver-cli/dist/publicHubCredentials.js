import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { events, mailbox } from '@evomap/evolver-core';
import { isNodeSecret, parseNodeSecretVersion } from '@evomap/evolver-adapter-public';
import { resolveExplicitNodeCredentials } from './identityHome.js';
/** The running proxy's Hub auth state in the shared store (`proxyDaemon` HUB_AUTH_STATUS_STATE_KEY). */
const PROXY_HUB_AUTH_STATUS = 'hub:auth_status';
function uniqueStrings(values) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
        if (seen.has(value))
            continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}
/**
 * The EXPLICIT home overrides (EVOMAP_HOME / EVOMAP_DIR / EVOLVER_HOME) honored by the Hub credential layer,
 * resolved purely from the passed env with no process.env fallback.
 */
export function explicitRecipeHomes(env) {
    // Identity-first order (#555 T2): EVOMAP_HOME is THE identity home and outranks the state root
    // (EVOLVER_HOME), shared across read and rotation persistence so dual-home setups stay consistent.
    const explicit = [
        env['EVOMAP_HOME'],
        env['EVOMAP_DIR'],
        env['EVOLVER_HOME'],
    ];
    return uniqueStrings(explicit.map((value) => value?.trim()).filter((value) => Boolean(value)));
}
function recipeHomeCandidates(env) {
    const explicitHomes = explicitRecipeHomes(env);
    if (explicitHomes.length > 0)
        return explicitHomes;
    const candidates = [
        env['HOME'] ? join(env['HOME'], '.evomap') : undefined,
        events.evomapHome(),
    ];
    return uniqueStrings(candidates.map((value) => value?.trim()).filter((value) => Boolean(value)));
}
function recipeProxyStorePath(env) {
    const configuredStore = env['EVOLVER_PROXY_STORE'];
    if (configuredStore && configuredStore.length > 0)
        return configuredStore;
    const configuredHome = env['EVOLVER_HOME'];
    const evomapHome = configuredHome && configuredHome.length > 0
        ? configuredHome
        : join(env['HOME'] || homedir(), '.evomap');
    return join(evomapHome, 'proxy', 'mailbox.db');
}
function readTrimmedFile(path) {
    try {
        if (!existsSync(path))
            return undefined;
        const value = readFileSync(path, 'utf8').trim();
        return value.length > 0 ? value : undefined;
    }
    catch {
        return undefined;
    }
}
export function readLegacyNodeId(evomapDir) {
    return readTrimmedFile(join(evomapDir, 'node_id'));
}
function readLegacyNodeSecret(evomapDir) {
    const secret = readTrimmedFile(join(evomapDir, 'node_secret'));
    return secret && isNodeSecret(secret) ? secret : undefined;
}
function readLegacyNodeSecretVersion(evomapDir) {
    return parseNodeSecretVersion(readTrimmedFile(join(evomapDir, 'node_secret_version')));
}
function readStoreNodeCredentials(env) {
    const storePath = recipeProxyStorePath(env);
    if (!existsSync(storePath))
        return undefined;
    const store = new mailbox.MailboxStore({ path: storePath });
    try {
        const nodeId = store.getState('node_id')?.trim() || undefined;
        const storedSecret = store.getState('node_secret');
        const nodeSecret = storedSecret && isNodeSecret(storedSecret) ? storedSecret : undefined;
        const nodeSecretVersion = parseNodeSecretVersion(store.getState('node_secret_version'));
        const source = store.getState('node_secret_source') || undefined;
        return {
            ...(nodeId ? { nodeId } : {}),
            ...(nodeSecret ? { nodeSecret } : {}),
            ...(nodeSecretVersion !== undefined ? { nodeSecretVersion } : {}),
            ...(source ? { source } : {}),
        };
    }
    finally {
        store.close();
    }
}
function pairedStoreNodeSecretVersion(secret, stored) {
    if (!stored?.nodeSecretVersion)
        return undefined;
    return stored.nodeSecret === secret ? stored.nodeSecretVersion : undefined;
}
function pairedLegacyNodeSecretVersion(secret, dirs) {
    for (const dir of dirs) {
        const nodeSecretVersion = readLegacyNodeSecretVersion(dir);
        if (nodeSecretVersion === undefined)
            continue;
        const rawSecret = readTrimmedFile(join(dir, 'node_secret'));
        if (rawSecret === secret)
            return nodeSecretVersion;
    }
    return undefined;
}
function firstLegacyNodeCredentials(dirs) {
    for (const dir of dirs) {
        const nodeSecret = readLegacyNodeSecret(dir);
        if (!nodeSecret)
            continue;
        const nodeSecretVersion = readLegacyNodeSecretVersion(dir);
        return {
            dir,
            nodeSecret,
            ...(nodeSecretVersion !== undefined ? { nodeSecretVersion } : {}),
            nodeId: readLegacyNodeId(dir),
        };
    }
    return undefined;
}
function resolveOAuthSenderId(env, oauthDir) {
    const evomapNodeId = env['EVOMAP_NODE_ID']?.trim();
    if (evomapNodeId)
        return evomapNodeId;
    const identityNodeId = readLegacyNodeId(oauthDir);
    if (identityNodeId)
        return identityNodeId;
    const a2aNodeId = env['A2A_NODE_ID']?.trim();
    if (a2aNodeId)
        return a2aNodeId;
    return readStoreNodeCredentials(env)?.nodeId;
}
function buildStoredCredentials(defaultHome, stored, senderId) {
    return {
        evomapDir: defaultHome, rotatePersistDir: defaultHome, senderId,
        ...(stored.nodeSecret ? { nodeSecret: stored.nodeSecret } : {}),
        ...(stored.nodeSecretVersion !== undefined ? { nodeSecretVersion: stored.nodeSecretVersion } : {}),
    };
}
function buildOAuthCredentials(env, oauthDir) {
    return { evomapDir: oauthDir, senderId: resolveOAuthSenderId(env, oauthDir), rotatePersistDir: oauthDir };
}
function resolvePairedStoredSenderId(stored, fromEnv, explicitSenderId, legacy) {
    if (!stored?.nodeSecret)
        return undefined;
    if (stored.nodeId)
        return stored.nodeId;
    if (fromEnv === stored.nodeSecret)
        return explicitSenderId;
    return legacy?.nodeSecret === stored.nodeSecret ? legacy.nodeId : undefined;
}
function buildFromEnvCredentials(defaultHome, fromEnv, envVersion, explicitSenderId, stored, homeCandidates, legacy) {
    const nodeSecretVersion = envVersion ?? pairedStoreNodeSecretVersion(fromEnv, stored) ?? pairedLegacyNodeSecretVersion(fromEnv, homeCandidates);
    const senderId = explicitSenderId ?? (legacy?.nodeSecret === fromEnv ? legacy.nodeId : undefined);
    return { evomapDir: defaultHome, nodeSecret: fromEnv, senderId, rotatePersistDir: defaultHome, ...(nodeSecretVersion !== undefined ? { nodeSecretVersion } : {}) };
}
function buildLegacyFileCredentials(legacy) {
    return {
        evomapDir: legacy.dir, nodeSecret: legacy.nodeSecret, senderId: legacy.nodeId, rotatePersistDir: legacy.dir,
        ...(legacy.nodeSecretVersion !== undefined ? { nodeSecretVersion: legacy.nodeSecretVersion } : {}),
    };
}
function shouldUseRotatedStore(stored, explicit, pairedSenderId, preferOAuth) {
    if (stored?.source !== 'hub_rotate' || !stored.nodeSecret || preferOAuth)
        return false;
    return !(explicit.nodeSecret && explicit.senderId && explicit.nodeSecret !== stored.nodeSecret && pairedSenderId !== explicit.senderId);
}
/** Resolve public Hub credentials across explicit env vars, proxy store, legacy files, and OAuth token.json. */
export function resolvePublicHubCredentials(env, opts = {}) {
    const homeCandidates = recipeHomeCandidates(env);
    const defaultHome = homeCandidates[0] ?? events.evomapHome();
    const explicit = resolveExplicitNodeCredentials(env);
    const storedCandidate = readStoreNodeCredentials(env);
    const stored = storedCandidate?.source?.startsWith('pending_') ? undefined : storedCandidate;
    const legacy = firstLegacyNodeCredentials(homeCandidates);
    const pairedSenderId = resolvePairedStoredSenderId(stored, explicit.nodeSecret, explicit.senderId, legacy);
    const existingOAuthDir = homeCandidates.find((dir) => existsSync(join(dir, 'token.json')));
    const preferOAuth = Boolean(opts.preferOAuthOverAmbientLegacy && existingOAuthDir);
    if (shouldUseRotatedStore(stored, explicit, pairedSenderId, preferOAuth)) {
        return buildStoredCredentials(defaultHome, stored, pairedSenderId);
    }
    if (explicit.nodeSecret) {
        const envVersion = parseNodeSecretVersion(explicit.nodeSecretVersion);
        return buildFromEnvCredentials(defaultHome, explicit.nodeSecret, envVersion, explicit.senderId, stored, homeCandidates, legacy);
    }
    if (preferOAuth && existingOAuthDir)
        return buildOAuthCredentials(env, existingOAuthDir);
    if (stored?.nodeSecret)
        return buildStoredCredentials(defaultHome, stored, pairedSenderId);
    if (legacy)
        return buildLegacyFileCredentials(legacy);
    return buildOAuthCredentials(env, existingOAuthDir ?? defaultHome);
}
function setOptionalStoreState(store, key, value) {
    store.setState(key, value ?? '');
}
function writeLegacyNodeSecretVersion(version, evomapDir) {
    const versionPath = join(evomapDir, 'node_secret_version');
    if (version !== undefined) {
        writeFileSync(versionPath, String(version), { encoding: 'utf8', mode: 0o600 });
        return;
    }
    if (existsSync(versionPath))
        unlinkSync(versionPath);
}
function persistLegacyNodeSecret(secret, version, evomapDir) {
    if (!isNodeSecret(secret))
        return;
    try {
        mkdirSync(evomapDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(evomapDir, 'node_secret'), secret, { encoding: 'utf8', mode: 0o600 });
        writeLegacyNodeSecretVersion(version, evomapDir);
    }
    catch {
        // Mailbox persistence is authoritative for v2; legacy file persistence is best effort.
    }
}
function persistLegacyNodeSecretVersion(version, evomapDir) {
    try {
        mkdirSync(evomapDir, { recursive: true, mode: 0o700 });
        writeLegacyNodeSecretVersion(version, evomapDir);
    }
    catch {
        // Mailbox persistence is authoritative for v2; legacy file persistence is best effort.
    }
}
/** Persist a Hub-rotated legacy node secret to both the proxy store and best-effort legacy files. */
export function persistRotatedNodeSecret(secret, version, nodeId, env, legacyDir) {
    const storePath = recipeProxyStorePath(env);
    const store = new mailbox.MailboxStore({ path: storePath });
    try {
        store.writeStateTransaction(() => {
            const proxyNodeId = store.getState('node_id')?.trim();
            if (nodeId)
                store.setState('node_id', nodeId);
            store.setState('node_secret', secret);
            setOptionalStoreState(store, 'node_secret_version', version !== undefined ? String(version) : undefined);
            store.setState('node_secret_source', 'hub_rotate');
            const sameNode = !nodeId || !proxyNodeId || nodeId === proxyNodeId;
            if (sameNode && store.getState(PROXY_HUB_AUTH_STATUS) === 'auth_failed')
                store.setState(PROXY_HUB_AUTH_STATUS, '');
            return undefined;
        });
    }
    finally {
        store.close();
    }
    persistLegacyNodeSecret(secret, version, legacyDir);
}
/** Persist a Hub-discovered node_id to both the proxy store and the legacy identity file. */
export function persistRecipeNodeId(nodeId, env, legacyDir) {
    const store = new mailbox.MailboxStore({ path: recipeProxyStorePath(env) });
    try {
        store.setState('node_id', nodeId);
    }
    finally {
        store.close();
    }
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(legacyDir, 'node_id'), nodeId, { encoding: 'utf8', mode: 0o600 });
}
/** Persist an updated node_secret_version to both the proxy store and legacy files. */
export function persistNodeSecretVersion(version, env, legacyDir) {
    const storePath = recipeProxyStorePath(env);
    const store = new mailbox.MailboxStore({ path: storePath });
    try {
        setOptionalStoreState(store, 'node_secret_version', version !== undefined ? String(version) : undefined);
    }
    finally {
        store.close();
    }
    persistLegacyNodeSecretVersion(version, legacyDir);
}