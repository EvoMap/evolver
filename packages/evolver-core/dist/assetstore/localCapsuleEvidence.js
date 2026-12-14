import { join } from 'node:path';
import { assertAssetStoreDirectoryIdentity, captureAssetStoreDirectoryIdentity, readUtf8Regular, regularFileFingerprint, replaceUtf8Durable, syncUtf8Regular, UnsafeAssetStorePathError, } from './assetStoreStorage.js';
const FILE = '.local-capsule-evidence.json';
const SCHEMA = 'evolver.local-capsule-evidence.v1';
const MAX_BYTES = 64 * 1024 * 1024;
const ASSET_ID = /^sha256:[a-f0-9]{64}$/;
export const MAX_LOCAL_EVIDENCE_QUOTES = 3;
export const MAX_LOCAL_EVIDENCE_QUOTE_CHARS = 2_048;
function isAssetId(value) {
    return typeof value === 'string' && ASSET_ID.test(value);
}
export function validateLocalCapsuleEvidence(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('local_capsule_evidence_invalid');
    const row = value;
    const { version, capsuleAssetId, geneAssetId, eventAssetId, requestDigest, quotes } = row;
    if (Object.keys(row).some((key) => !['version', 'capsuleAssetId', 'geneAssetId', 'eventAssetId', 'requestDigest', 'quotes'].includes(key))
        || version !== 1 || !isAssetId(capsuleAssetId) || !isAssetId(geneAssetId) || !isAssetId(eventAssetId) || !isAssetId(requestDigest)
        || !Array.isArray(quotes) || quotes.length < 1 || quotes.length > MAX_LOCAL_EVIDENCE_QUOTES
        || quotes.some((quote) => typeof quote !== 'string' || !quote.trim() || quote.length > MAX_LOCAL_EVIDENCE_QUOTE_CHARS)) {
        throw new Error('local_capsule_evidence_invalid');
    }
    return { version: 1, capsuleAssetId, geneAssetId, eventAssetId, requestDigest, quotes: [...quotes] };
}
/** The store lock protects this read and any subsequent update. */
export function readLocalCapsuleEvidence(baseDir) {
    const path = join(baseDir, FILE);
    const expectedDirectory = captureAssetStoreDirectoryIdentity(baseDir);
    const expectedFingerprint = regularFileFingerprint(path);
    const raw = readUtf8Regular(path, MAX_BYTES);
    assertAssetStoreDirectoryIdentity(baseDir, expectedDirectory);
    if (regularFileFingerprint(path) !== expectedFingerprint)
        throw new UnsafeAssetStorePathError('asset_file', 'path_changed');
    const rows = new Map();
    const snapshot = { rows, expectedDirectory, expectedFingerprint };
    if (raw === null)
        return snapshot;
    let value;
    try {
        value = JSON.parse(raw);
    }
    catch {
        throw new Error('local_capsule_evidence_corrupt');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('local_capsule_evidence_corrupt');
    const document = value;
    if (document['schema'] !== SCHEMA || !Array.isArray(document['rows']))
        throw new Error('local_capsule_evidence_corrupt');
    for (const value of document['rows']) {
        const row = validateLocalCapsuleEvidence(value);
        if (rows.has(row.capsuleAssetId))
            throw new Error('local_capsule_evidence_corrupt');
        rows.set(row.capsuleAssetId, row);
    }
    return snapshot;
}
export function prepareLocalCapsuleEvidence(rows) {
    const body = JSON.stringify({ schema: SCHEMA, rows }) + '\n';
    if (Buffer.byteLength(body) > MAX_BYTES)
        throw new Error('local_capsule_evidence_store_full');
    return body;
}
export function writeLocalCapsuleEvidence(baseDir, body, snapshot) {
    const path = join(baseDir, FILE);
    replaceUtf8Durable(path, body, snapshot);
    syncUtf8Regular(path, body, {
        expectedDirectory: snapshot.expectedDirectory,
        expectedFingerprint: regularFileFingerprint(path),
    });
}