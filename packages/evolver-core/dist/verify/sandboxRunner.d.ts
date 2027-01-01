import type { CommandRunner } from './validation.js';
export interface SandboxResourceBudget {
    memoryBytes: number;
    processes: number;
}
/** The requested aggregate budget, or null when it is outside the bounds a caller may ask for. */
export declare function sandboxResourceBudget(requested: SandboxResourceBudget | undefined): SandboxResourceBudget | null;
export interface SandboxOptions {
    /** Per-command timeout (ms); clamped to 10 minutes. Default 60s. */
    timeoutMs?: number;
    /** Working directory; default = a fresh temp dir, wiped after the command. */
    cwd?: string;
    /** Env keys that reach the child (default = a minimal safe set). */
    envAllowKeys?: readonly string[];
    /**
     * Run the command in a fresh network namespace (no network) — a validation command shouldn't need the net,
     * and cutting it blocks exfiltration (#26). Uses `unshare -r -n` (unprivileged user+net namespace). FAIL-SAFE:
     * if unshare/userns is unavailable, the command is DENIED rather than run with network. Default off.
     */
    noNetwork?: boolean;
    /**
     * Hide the user's credential directories from the command via a mount namespace (#26 FS half): a validation
     * command runs in a fresh temp cwd and has no business reading ~/.evomap (node_secret), ~/.ssh, ~/.aws, etc.
     * — an empty tmpfs is mounted over each (inside the ns only; the host is untouched). FAIL-SAFE: denied if
     * unprivileged mount namespaces are unavailable. Binaries live outside these dirs, so the command still runs.
     */
    hideHomeSecrets?: boolean;
    /** Remount the inherited filesystem read-only inside the mount namespace, leaving only an isolated /tmp writable. */
    readOnlyFilesystem?: boolean;
    /** Minimal chroot with a read-only source bind, private HOME/devices/processes, and no inherited host root. */
    privateRootFilesystem?: boolean;
    /** Host scratch directory exposed as the sandbox's only writable filesystem. */
    writableTmpDir?: string;
    /** Read-only checkout root remounted at its original absolute path after HOME and /tmp are hidden. */
    readOnlyRoot?: string;
    /** Read-only tier: dependency directories (outside the checkout) the workload may read but never write. */
    extraReadRoots?: readonly string[];
    /** Windows stages dependencies in a private snapshot instead of linking back to the host. */
    dependencySourceRoot?: string;
    /** Canonical venv explicitly provided by the dependency mirror. */
    mirroredVenvRoot?: string;
    /** Read-only tier: the checkout is a disposable copy the workload may write; everything else stays read-only. */
    writableReadOnlyRoot?: boolean;
    /** Aggregate memory/process budget for `resourceLimits`; defaults to 1 GiB and 64 processes. */
    resourceBudget?: SandboxResourceBudget;
    /** Put the full command tree in a bounded cgroup v2. Required by verified Skill execution. */
    resourceLimits?: boolean;
    /** Injected unshare-availability probe (test seam). Default: a real `unshare -r -m -n true` check (cached). */
    unshareCheck?: () => boolean;
    /** Injected cgroup allocator (test seam). */
    resourceGroupFactory?: (budget: SandboxResourceBudget) => SandboxResourceGroup | null;
    /** Cooperative cancellation for the current validation command. */
    signal?: AbortSignal;
}
export interface SandboxResourceGroup {
    procsFile: string;
    cleanup: () => void;
}
/** Configure an already-created cgroup. Kept separate so limit values are testable without resource exhaustion. */
export declare function configureSandboxResourceGroup(path: string, budget?: SandboxResourceBudget): boolean;
/** Allocate a delegated cgroup v2 for one validation command. Returns null unless every limit is enforceable. */
export declare function createSandboxResourceGroup(budget?: SandboxResourceBudget): SandboxResourceGroup | null;
/** Join the cgroup before exec, so attacker-controlled code never runs outside the aggregate resource budget. */
export declare function resourceLimitedCommand(cmd: string, args: readonly string[], procsFile: string): {
    cmd: string;
    args: string[];
};
export declare function sandboxResourceLimitsAvailable(): boolean;
/** Wrap an (executable,args) in unprivileged namespaces per the requested isolation (pure — testable). */
export interface IsolationCommandOptions {
    noNetwork?: boolean;
    hideHomeSecrets?: boolean;
    readOnlyFilesystem?: boolean;
    privateRootFilesystem?: boolean;
    javascriptRuntime?: boolean;
    writableTmpDir?: string;
    readOnlyRoot?: string;
    cwd?: string;
    /** Read-only tier: absolute path exec'd after privileges drop; defaults to the bound runtime at /tmp/node. */
    workloadBin?: string;
    /** Read-only tier: directories under $HOME re-exposed read-only at their original paths. */
    homeBindRoots?: readonly string[];
    /** Read-only tier: `[link, target]` symlinks under $HOME recreated in the hidden HOME. */
    homeLinks?: ReadonlyArray<readonly [string, string]>;
    /** Read-only tier: leave the bound checkout writable (a disposable verification copy). */
    writableReadOnlyRoot?: boolean;
}
export declare function isolationCommand(bin: string, args: readonly string[], opts: IsolationCommandOptions): {
    cmd: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    cleanup?: () => void;
};
/** Whether unprivileged user+mount+net namespaces (`unshare -r -m -n`) work here (cached) — covers both isolation modes. */
export declare function unshareNetAvailable(): boolean;
/**
 * Build a hardened CommandRunner. The executable allowlist is the ValidationPlan's job (runValidation);
 * this only hardens how an allowed command runs.
 */
export declare function makeSandboxRunner(opts?: SandboxOptions): CommandRunner;