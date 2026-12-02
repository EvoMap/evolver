const ROUTE_NOT_FOUND_CODES = new Set(['route_not_found', 'endpoint_not_found', 'not_implemented', 'cannot_post']);
const BUSINESS_404_CODES = new Set(['bounty_not_found', 'node_not_found', 'user_not_found', 'account_not_found', 'question_not_found']);
export function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
export function strField(rec, ...keys) {
    for (const key of keys) {
        const val = rec[key];
        if (typeof val === 'string' && val.trim().length > 0)
            return val.trim();
    }
    return undefined;
}
export function numField(rec, ...keys) {
    for (const key of keys) {
        const raw = rec[key];
        const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() ? Number(raw) : NaN);
        if (Number.isFinite(n))
            return n;
    }
    return undefined;
}
export function clientErrorField(err, ...keys) {
    const body = asRecord(err.body) ?? {};
    const payload = asRecord(body['payload']) ?? body;
    return strField(payload, ...keys) ?? strField(body, ...keys);
}
function isRouteUnavailableCode(code) {
    return code !== undefined && ROUTE_NOT_FOUND_CODES.has(code);
}
export function isRouteNotFound(err) {
    return err.status === 404 && isRouteUnavailableCode(clientErrorField(err, 'error', 'code')?.toLowerCase());
}
export function isRouteUnavailable(err) {
    const code = clientErrorField(err, 'error', 'code')?.toLowerCase();
    if (isRouteUnavailableCode(code))
        return true;
    if (err.status === 405 || err.status === 501)
        return true;
    return err.status === 404 && (!code || !BUSINESS_404_CODES.has(code));
}