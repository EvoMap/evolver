const GENE_ASSET_ID = /^sha256:[a-f0-9]{64}$/;
const INVALID_IDENTIFIER_CHAR = /[^A-Za-z0-9._:-]/;
const MAX_EVIDENCE_ROWS = 512;
const ROLLBACK_PHASES = [
    'snapshot', 'replace', 'health-failed', 'restore', 'restart-old', 'verify-old', 'release',
];
function isGeneAssetId(value) {
    return typeof value === 'string' && value.length === 71 && GENE_ASSET_ID.test(value);
}
function isIdentifier(value) {
    return typeof value === 'string' && value.length >= 1 && value.length <= 128 && !INVALID_IDENTIFIER_CHAR.test(value);
}
function readRows(value) {
    if (!Array.isArray(value) || value.length > MAX_EVIDENCE_ROWS)
        return undefined;
    const rows = [];
    for (const row of value) {
        if (!Array.isArray(row) || row.length !== 3)
            return undefined;
        const [first, second, third] = row;
        if (!isIdentifier(first) || !isIdentifier(second) || !isIdentifier(third))
            return undefined;
        rows.push([first, second, third]);
    }
    return rows;
}
function checkRollback(operation, head, rows) {
    let next = 0;
    for (const [rowOperation, rowHead, phase] of rows) {
        if (rowOperation !== operation || rowHead !== head)
            continue;
        const phaseIndex = ROLLBACK_PHASES.indexOf(phase);
        if (phaseIndex === -1)
            return undefined;
        // A return to an earlier phase invalidates the accumulated witness.
        if (phaseIndex === 0)
            next = 1;
        else if (phaseIndex === next)
            next += 1;
        else if (phaseIndex < next - 1)
            next = 0;
    }
    return next === ROLLBACK_PHASES.length
        ? { status: 'rolled_back', releaseAllowed: true }
        : { status: 'hold', releaseAllowed: false };
}
function partitionOwner(owner, rows) {
    const seen = new Set();
    const remove = [];
    const retain = [];
    for (const [id, rowOwner, state] of rows) {
        if (seen.has(id))
            return undefined;
        seen.add(id);
        const destination = rowOwner === owner && state === 'stale' ? remove : retain;
        destination.push(id);
    }
    return { remove: remove.sort(), retain: retain.sort() };
}
/** Assesses caller-supplied facts without certifying host state or authorizing an operation. */
export function evaluateRecallDecision(input) {
    if (input === null || typeof input !== 'object' || Array.isArray(input))
        return undefined;
    const { version, kind, gene_asset_id, operation, head, owner, rows: rawRows } = input;
    if (version !== 1 || !isGeneAssetId(gene_asset_id))
        return undefined;
    const rows = readRows(rawRows);
    if (!rows)
        return undefined;
    const receipt = { version: 1, gene_asset_id, source: 'caller_snapshot' };
    if (kind === 'rollback' && isIdentifier(operation) && isIdentifier(head)) {
        const decision = checkRollback(operation, head, rows);
        return decision && { ...receipt, kind, decision };
    }
    if (kind === 'runner-owner' && isIdentifier(owner) && owner.toLowerCase() !== 'unknown') {
        const decision = partitionOwner(owner, rows);
        return decision && { ...receipt, kind, decision };
    }
    return undefined;
}