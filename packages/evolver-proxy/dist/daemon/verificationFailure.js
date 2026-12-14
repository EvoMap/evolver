const MAX_OUTPUT_CHARS = 400;
export function verificationFailure(reason, detail = {}) {
    const output = detail.output?.trim();
    return {
        failed: true, reason, ...(detail.check ? { check: detail.check } : {}), ...(detail.exit !== undefined ? { exit: detail.exit } : {}),
        ...(output ? { output: output.length > MAX_OUTPUT_CHARS ? `…${output.slice(-(MAX_OUTPUT_CHARS - 1))}` : output } : {}),
    };
}
export function isVerificationFailure(value) {
    return typeof value === 'object' && value !== null && value.failed === true;
}
export function sandboxFailureOf(result, scrub) {
    if (result.cancelled)
        return verificationFailure('aborted');
    if (result.failureReason)
        return verificationFailure('sandbox_failed', { output: result.failureReason });
    const skipped = result.skipped[0];
    if (skipped)
        return verificationFailure('checks_skipped', { check: skipped.cmd, output: skipped.reason });
    const failed = result.results.find((row) => !row.passed);
    return failed
        ? verificationFailure('check_failed', { check: failed.cmd, exit: failed.exitCode, output: scrub(failed.stdoutSummary) })
        : verificationFailure('evidence_mismatch');
}