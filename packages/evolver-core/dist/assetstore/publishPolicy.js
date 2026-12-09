import { join } from 'node:path';
import { ensureAssetStoreDirectory, readUtf8Regular, replaceUtf8Durable, withAssetStoreLock } from './assetStoreStorage.js';
export const PUBLISH_POLICY_SCHEMA = 'evolver.publish-policy.v1';
export const PUBLISH_POLICY_FILE = 'publish-policy.json';
export const PUBLISH_MODES = ['auto', 'manual'];
const policyOf = (mode) => ({ mode, backgroundAutoPublish: mode === 'auto' });
/**
 * The node's publish policy. No file keeps today's behaviour (`auto`); a file that cannot be read or parsed is read as
 * `manual`, because someone asked for a policy there and silently publishing would break that promise.
 */
export function readPublishPolicy(baseDir) {
    let raw;
    try {
        raw = readUtf8Regular(join(baseDir, PUBLISH_POLICY_FILE), 64 * 1024);
    }
    catch {
        return policyOf('manual');
    }
    if (raw === null)
        return policyOf('auto');
    try {
        const parsed = JSON.parse(raw);
        return parsed['schema'] === PUBLISH_POLICY_SCHEMA && parsed['mode'] === 'auto' ? policyOf('auto') : policyOf('manual');
    }
    catch {
        return policyOf('manual');
    }
}
/** `--require-publish-policy manual` on `evolver proxy` / `evolver autoexec` is carried to child processes by this variable. */
export const REQUIRE_PUBLISH_POLICY_ENV = 'EVOLVER_REQUIRE_PUBLISH_POLICY';
export const REQUIRE_PUBLISH_POLICY_FLAG = '--require-publish-policy';
export class PublishPolicyRequirementError extends Error {
    code = 'publish_policy_not_manual';
    constructor(detail) {
        super(`publish policy is not manual (${detail}); refusing to start. Run \`evolver publish-policy set\` with {"mode":"manual"} first`);
        this.name = 'PublishPolicyRequirementError';
    }
}
/** The requirement, if any: unset/blank is none, `manual` is the only requirement, anything else is a startup error. */
export function parseRequiredPublishPolicy(value, source) {
    const trimmed = value?.trim();
    if (!trimmed)
        return undefined;
    if (trimmed === 'manual')
        return 'manual';
    throw new Error(`${source} accepts only "manual" (got ${JSON.stringify(trimmed.slice(0, 32))})`);
}
export function resolveRequiredPublishPolicy(env) {
    return parseRequiredPublishPolicy(env[REQUIRE_PUBLISH_POLICY_ENV], REQUIRE_PUBLISH_POLICY_ENV);
}
/**
 * Splits `--require-publish-policy <value>` / `--require-publish-policy=<value>` out of a command's argv, so the value
 * is never mistaken for a positional argument. A flag without a value is an error, never a silent no-op.
 */
export function takeRequirePublishPolicyFlag(argv) {
    const rest = [];
    let required;
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        const inline = arg.startsWith(`${REQUIRE_PUBLISH_POLICY_FLAG}=`);
        if (arg !== REQUIRE_PUBLISH_POLICY_FLAG && !inline) {
            rest.push(arg);
            continue;
        }
        const value = inline ? arg.slice(REQUIRE_PUBLISH_POLICY_FLAG.length + 1) : argv[++index];
        if (!value || (!inline && value.startsWith('-')))
            throw new Error(`${REQUIRE_PUBLISH_POLICY_FLAG} requires a value ("manual")`);
        required = parseRequiredPublishPolicy(value, REQUIRE_PUBLISH_POLICY_FLAG);
    }
    return { rest, required };
}
/**
 * Startup gate: reads the policy under the same lock `writePublishPolicy` holds, so it observes the settled result of any
 * `set` already in flight, and throws unless the node is `manual` with no background publishing. An unreadable file reads
 * as `manual` (see `readPublishPolicy`). The caller must also pin its own process to `manual`: this check is a snapshot,
 * and only the pin keeps a later flip of the shared file from re-enabling publishing in the process that passed it.
 */
export function assertPublishPolicyManual(baseDir) {
    ensureAssetStoreDirectory(baseDir);
    const policy = withAssetStoreLock(join(baseDir, '.assetstore.lock'), () => readPublishPolicy(baseDir));
    if (policy.mode !== 'manual' || policy.backgroundAutoPublish) {
        throw new PublishPolicyRequirementError(`mode=${policy.mode}, backgroundAutoPublish=${String(policy.backgroundAutoPublish)}`);
    }
    return policy;
}
export function writePublishPolicy(baseDir, mode, now = Date.now) {
    ensureAssetStoreDirectory(baseDir);
    withAssetStoreLock(join(baseDir, '.assetstore.lock'), () => {
        replaceUtf8Durable(join(baseDir, PUBLISH_POLICY_FILE), `${JSON.stringify({ schema: PUBLISH_POLICY_SCHEMA, mode, updatedAt: new Date(now()).toISOString() })}\n`);
    });
    return policyOf(mode);
}