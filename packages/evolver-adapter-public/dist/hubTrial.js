const asRecord = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const idOf = (record, key) => {
    const value = record?.[key];
    return typeof value === 'string' && value.trim() ? value : undefined;
};
function injectedTrial(rows) {
    for (const row of rows) {
        const record = asRecord(row);
        const trial = asRecord(record?.['trial']);
        const allocationId = idOf(trial, 'allocation_id');
        const assetId = idOf(record, 'asset_id') ?? idOf(asRecord(record?.['payload']), 'asset_id');
        if (trial?.['arm'] === 'inject' && allocationId && assetId)
            return { arm: 'inject', assetId, allocationId };
    }
    return undefined;
}
/** The trial a `/a2a/fetch` answer carries, if the Hub ran one on this recall; `rows` are the result rows the assets were read from. */
export function fetchTrialOf(body, rows) {
    const payload = asRecord(body['payload']) ?? body;
    const withheld = asRecord(payload['trial_withheld']);
    const assetId = idOf(withheld, 'asset_id');
    const withheldId = idOf(withheld, 'withheld_id');
    if (assetId && withheldId)
        return { arm: 'holdout', assetId, withheldId };
    return injectedTrial(rows);
}
/** The `/a2a/trial-control` body, which the Hub refuses whole if it carries any other field. */
export function trialControlBody(report) {
    return {
        asset_id: report.assetId,
        withheld_id: report.withheldId,
        task_id: report.taskId,
        ...(typeof report.passed === 'boolean' ? { passed: report.passed } : {}),
        ...(report.platform ? { platform: report.platform } : {}),
        ...(report.env ? { env: report.env } : {}),
    };
}
export function trialControlReceipt(body) {
    const receipt = asRecord(body['payload']) ?? body;
    if (receipt['recorded'] === true)
        return { recorded: true };
    return { recorded: false, reason: idOf(receipt, 'reason') ?? 'trial_control_unconfirmed' };
}