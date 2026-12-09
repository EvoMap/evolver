export declare const PUBLISH_POLICY_SCHEMA = "evolver.publish-policy.v1";
export declare const PUBLISH_POLICY_FILE = "publish-policy.json";
export declare const PUBLISH_MODES: readonly ["auto", "manual"];
export type PublishMode = (typeof PUBLISH_MODES)[number];
export interface PublishPolicy {
    mode: PublishMode;
    backgroundAutoPublish: boolean;
}
/**
 * The node's publish policy. No file keeps today's behaviour (`auto`); a file that cannot be read or parsed is read as
 * `manual`, because someone asked for a policy there and silently publishing would break that promise.
 */
export declare function readPublishPolicy(baseDir: string): PublishPolicy;
/** `--require-publish-policy manual` on `evolver proxy` / `evolver autoexec` is carried to child processes by this variable. */
export declare const REQUIRE_PUBLISH_POLICY_ENV = "EVOLVER_REQUIRE_PUBLISH_POLICY";
export declare const REQUIRE_PUBLISH_POLICY_FLAG = "--require-publish-policy";
export type RequiredPublishPolicy = 'manual';
export declare class PublishPolicyRequirementError extends Error {
    readonly code = "publish_policy_not_manual";
    constructor(detail: string);
}
/** The requirement, if any: unset/blank is none, `manual` is the only requirement, anything else is a startup error. */
export declare function parseRequiredPublishPolicy(value: string | undefined, source: string): RequiredPublishPolicy | undefined;
export declare function resolveRequiredPublishPolicy(env: NodeJS.ProcessEnv): RequiredPublishPolicy | undefined;
/**
 * Splits `--require-publish-policy <value>` / `--require-publish-policy=<value>` out of a command's argv, so the value
 * is never mistaken for a positional argument. A flag without a value is an error, never a silent no-op.
 */
export declare function takeRequirePublishPolicyFlag(argv: readonly string[]): {
    rest: string[];
    required: RequiredPublishPolicy | undefined;
};
/**
 * Startup gate: reads the policy under the same lock `writePublishPolicy` holds, so it observes the settled result of any
 * `set` already in flight, and throws unless the node is `manual` with no background publishing. An unreadable file reads
 * as `manual` (see `readPublishPolicy`). The caller must also pin its own process to `manual`: this check is a snapshot,
 * and only the pin keeps a later flip of the shared file from re-enabling publishing in the process that passed it.
 */
export declare function assertPublishPolicyManual(baseDir: string): PublishPolicy;
export declare function writePublishPolicy(baseDir: string, mode: PublishMode, now?: () => number): PublishPolicy;