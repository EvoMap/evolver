// Hardened sandbox CommandRunner (ported from v1 src/gep/validator/sandboxExecutor.js). Fills the
// CommandRunner seam in validation.ts so the validator role can actually EXECUTE validation commands
// (e.g. `node test.js`) to verify an evolution — safely, without trusting the caller. The executable
// allowlist stays data-driven in the ValidationPlan (runValidation checks it before calling this); this
// module hardens EXECUTION: blocked node eval-flags, shell-metachar rejection, a fresh wiped temp cwd,
// a scrubbed env (no secrets leak in), and a SIGKILL timeout. Output is folded + truncated.
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, rmdirSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { watchProcessGroup } from './processGroupWatchdog.js';
import { accountHome, seatbeltCommand, seatbeltIsolationAvailable } from './seatbeltSandbox.js';
import { runWindowsSandbox } from './windowsSandbox.js';
import { validationCommandRejection } from './validationCommandPolicy.js';
import { resolveValidationToolchain, safeValidationReadRoots } from './validationToolchain.js';
import { PRIVATE_ROOT_GUARDIAN, privateRootFilesystemSetup, privateRootPathsAllowed, sourceHasNestedMounts } from './privateRootFilesystem.js';
import { trustedValidationRuntime } from './trustedValidationRuntime.js';
import { classifyNodeValidationInvocation, isNodeExecutable, nodeFlagViolation, parseValidationInvocation, SHELL_METACHARS, } from './validationSyntax.js';
const RUN_MARKER_VAR = 'EVOLVER_SANDBOX_RUN';
const realPaths = (paths) => paths.flatMap((path) => {
    if (!path)
        return [];
    try {
        return [realpathSync(path)];
    }
    catch {
        return [];
    }
});
// Only temporary directories count: a manual run may validate a person's own project, where their processes work.
function runDirectories(...paths) {
    const temporary = realPaths([tmpdir(), '/var/tmp']);
    return [...new Set(realPaths(paths).filter((path) => temporary.some((root) => pathIsWithin(root, path))))];
}
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 4000;
const PROCESS_TREE_KILL_TIMEOUT_MS = 5_000;
const PROCESS_TREE_EXIT_WAIT_MS = 5_000;
const CGROUP_ROOT = '/sys/fs/cgroup';
const TRUSTED_SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';
const SYSTEM_SH = '/bin/sh';
const SYSTEM_UNSHARE = ['/usr/bin/unshare', '/bin/unshare'].find((path) => existsSync(path)) ?? '/usr/bin/unshare';
const RESOURCE_LIMITS = {
    memoryBytes: 1024 * 1024 * 1024,
    processes: 64,
    cpuQuota: '100000 100000',
    scratchBytes: 256 * 1024 * 1024,
};
const DEFAULT_RESOURCE_BUDGET = { memoryBytes: RESOURCE_LIMITS.memoryBytes, processes: RESOURCE_LIMITS.processes };
// A full test suite (vitest forks a worker per core) needs several GiB; beyond these bounds a budget stops being one.
const RESOURCE_BUDGET_BOUNDS = { memoryBytes: [256 * 1024 * 1024, 32 * 1024 * 1024 * 1024], processes: [16, 1024] };
/** The requested aggregate budget, or null when it is outside the bounds a caller may ask for. */
export function sandboxResourceBudget(requested) {
    const budget = requested ?? DEFAULT_RESOURCE_BUDGET;
    const within = (value, [min, max]) => Number.isSafeInteger(value) && value >= min && value <= max;
    return within(budget.memoryBytes, RESOURCE_BUDGET_BOUNDS.memoryBytes) && within(budget.processes, RESOURCE_BUDGET_BOUNDS.processes)
        ? { memoryBytes: budget.memoryBytes, processes: budget.processes }
        : null;
}
// Env scrub: only these keys reach the child, so node-secrets/tokens in the parent env cannot leak into validation.
const DEFAULT_ENV_ALLOW = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'SYSTEMROOT'];
/** Credential dirs hidden under $HOME when hideHomeSecrets is set (dirs only — never where binaries live). */
const SECRET_HOME_DIRS = ['.evomap', '.ssh', '.aws', '.gnupg', '.docker', '.kube'];
// Fixed setup run inside the mount ns: tmpfs over each existing secret dir, then exec the command. The command
// is passed as POSITIONAL args (`exec "$@"`), never interpolated into the script — no shell-injection vector.
const HIDE_SECRETS_SETUP = `PATH=${TRUSTED_SYSTEM_PATH}; export PATH; for d in ${SECRET_HOME_DIRS.map((d) => `"$HOME/${d}"`).join(' ')}; do if [ -d "$d" ]; then mount -t tmpfs none "$d" 2>/dev/null || exit 126; fi; done`;
const READ_ONLY_FILESYSTEM_SETUP = [
    // The runner's PATH is meant for the workload; setup itself only ever resolves trusted system tools.
    'workload_path="$PATH"',
    `PATH=${TRUSTED_SYSTEM_PATH}; export PATH`,
    'session_tmp="$1"; shift',
    'validation_root="$1"; shift',
    'validation_cwd="$1"; shift',
    'host_bin="$1"; shift',
    'workload_bin="$1"; shift',
    'source_writable="$1"; shift',
    'bind_count="$1"; shift',
    'case "$workload_bin" in /*) ;; *) exit 126 ;; esac',
    'case "$source_writable" in 0|1) ;; *) exit 126 ;; esac',
    'case "$bind_count" in ""|*[!0-9]*) exit 126 ;; esac',
    '[ -n "$HOME" ] && [ "$HOME" != / ] && [ -d "$HOME" ] || exit 126',
    'case "$validation_cwd/" in "$validation_root/"*) ;; *) exit 126 ;; esac',
    'case "$HOME/" in "$validation_root/"*) exit 126 ;; esac',
    `mount -t tmpfs -o size=${RESOURCE_LIMITS.scratchBytes},nr_inodes=65536 none "$session_tmp" 2>/dev/null || exit 126`,
    'mkdir -p "$session_tmp/source" "$session_tmp/home" || exit 126',
    'mkdir -p "$session_tmp/dev" || exit 126',
    ': > "$session_tmp/node" || exit 126',
    'mount --bind "$validation_root" "$session_tmp/source" 2>/dev/null || exit 126',
    'mount --bind "$host_bin" "$session_tmp/node" 2>/dev/null || exit 126',
    // Toolchain and dependency directories under HOME are stashed before HOME is hidden, then bound back at their
    // original paths so the read-only remount below covers them like the rest of the host root.
    'mkdir -p "$session_tmp/binds" || exit 126',
    'i=0; while [ "$i" -lt "$bind_count" ]; do bind_root="$1"; shift; case "$bind_root/" in "$HOME"/?*) ;; *) exit 126 ;; esac; mkdir -p "$session_tmp/binds/$i" || exit 126; mount --bind "$bind_root" "$session_tmp/binds/$i" 2>/dev/null || exit 126; printf "%s" "$bind_root" > "$session_tmp/binds/$i.path" || exit 126; i=$((i + 1)); done',
    // Symlinks under HOME that toolchain paths resolve through (`cpython-3.11` → `cpython-3.11.15`) vanish with HOME
    // and are recreated in the empty one, so the spelled paths still reach the bound roots.
    'link_count="$1"; shift',
    'case "$link_count" in ""|*[!0-9]*) exit 126 ;; esac',
    'mkdir -p "$session_tmp/links" || exit 126',
    'i=0; while [ "$i" -lt "$link_count" ]; do case "$1/" in "$HOME"/?*) ;; *) exit 126 ;; esac; printf "%s" "$1" > "$session_tmp/links/$i.path" || exit 126; printf "%s" "$2" > "$session_tmp/links/$i.target" || exit 126; shift 2; i=$((i + 1)); done',
    'for device in null zero random urandom; do : > "$session_tmp/dev/$device" || exit 126; mount --bind "/dev/$device" "$session_tmp/dev/$device" 2>/dev/null || exit 126; done',
    'mount -t tmpfs none "$HOME" 2>/dev/null || exit 126',
    '[ ! -d /run ] || mount -t tmpfs none /run 2>/dev/null || exit 126',
    'mount -t tmpfs none /tmp 2>/dev/null || exit 126',
    'i=0; while [ "$i" -lt "$bind_count" ]; do bind_root="$(cat "$session_tmp/binds/$i.path")" || exit 126; mkdir -p "$bind_root" || exit 126; mount --bind "$session_tmp/binds/$i" "$bind_root" 2>/dev/null || exit 126; i=$((i + 1)); done',
    'i=0; while [ "$i" -lt "$link_count" ]; do link="$(cat "$session_tmp/links/$i.path")" || exit 126; mkdir -p -- "$(dirname -- "$link")" || exit 126; ln -s -- "$(cat "$session_tmp/links/$i.target")" "$link" || exit 126; i=$((i + 1)); done',
    'mkdir -p "$validation_root" || exit 126',
    'mount --bind "$session_tmp/source" "$validation_root" 2>/dev/null || exit 126',
    'mounts="$(findmnt -rn -o TARGET -R /)" || exit 126',
    '[ -n "$mounts" ] || exit 126',
    'printf "%s\\n" "$mounts" | while IFS= read -r target; do mount -o remount,bind,ro "$target" 2>/dev/null || exit 126; done || exit 126',
    'mount -o remount,bind,rw,exec "$session_tmp" 2>/dev/null || exit 126',
    '[ "$source_writable" = 0 ] || mount -o remount,bind,rw "$validation_root" 2>/dev/null || exit 126',
    'mount -t tmpfs -o mode=755,size=65536,nr_inodes=64 none /dev 2>/dev/null || exit 126',
    'for device in null zero random urandom; do : > "/dev/$device" || exit 126; mount --bind "$session_tmp/dev/$device" "/dev/$device" 2>/dev/null || exit 126; done',
    'mount -o remount,ro /dev 2>/dev/null || exit 126',
    'mount --rbind "$session_tmp" /tmp 2>/dev/null || exit 126',
    'cd "$validation_cwd" || exit 126',
    'export HOME=/tmp/home TMPDIR=/tmp TMP=/tmp TEMP=/tmp',
].join('; ');
const DROP_NAMESPACE_PRIVILEGES = [
    'supervisor_pid=$$',
    'exec 3<&0',
    'setpriv_bin="$(command -v setpriv)" || exit 126',
    'PATH="$workload_path"; export PATH',
    '"$setpriv_bin" --no-new-privs --securebits=+noroot,+noroot_locked --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- "$workload_bin" "$@" </dev/null 3<&- & workload_pid=$!',
    // The pipe is owned by the parent Node process. Kernel EOF is therefore a reliable parent-death signal,
    // including SIGKILL, while unshare --kill-child propagates supervisor death through the PID namespace.
    '(IFS= read -r _ <&3 || kill -KILL "$supervisor_pid") & watchdog_pid=$!',
    'exec 3<&-',
    'wait "$workload_pid"; status=$?',
    'kill "$watchdog_pid" 2>/dev/null || true',
    'wait "$watchdog_pid" 2>/dev/null || true',
    'exit "$status"',
].join('; ');
function pathIsWithin(root, target) {
    const rel = relative(root, target);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function currentCgroupPath() {
    const entry = readFileSync('/proc/self/cgroup', 'utf8')
        .split(/\r?\n/)
        .find((line) => line.startsWith('0::'));
    if (!entry)
        return null;
    const relativePath = entry.slice(3).replace(/^\/+/, '');
    const path = resolve(CGROUP_ROOT, relativePath);
    return pathIsWithin(CGROUP_ROOT, path) ? path : null;
}
/** Host configuration only: a delegated ancestor can distribute controllers while the daemon lives in a leaf. */
function sandboxCgroupParent() {
    const current = currentCgroupPath();
    if (!current)
        return null;
    const parent = process.env['EVOLVER_SANDBOX_CGROUP_PARENT'] ?? current;
    if (!isAbsolute(parent) || /[\0\r\n]/.test(parent) || resolve(parent) !== parent
        || !pathIsWithin(CGROUP_ROOT, parent) || !pathIsWithin(parent, current))
        return null;
    // Do not follow aliases or accept a directory with forged controller files on a normal filesystem.
    if (realpathSync(parent) !== parent || statfsSync(parent).type !== 0x63677270)
        return null;
    // The real hierarchy root has no cgroup.type; a namespaced mount root may still expose it.
    const typeFile = join(parent, 'cgroup.type');
    if ((parent !== CGROUP_ROOT || existsSync(typeFile)) && readFileSync(typeFile, 'utf8').trim() !== 'domain')
        return null;
    if (parent !== CGROUP_ROOT && readFileSync(join(parent, 'cgroup.procs'), 'utf8').trim() !== '')
        return null;
    const enabled = new Set(readFileSync(join(parent, 'cgroup.subtree_control'), 'utf8').trim().split(/\s+/));
    return ['cpu', 'memory', 'pids'].every((controller) => enabled.has(controller)) ? parent : null;
}
/** Configure an already-created cgroup. Kept separate so limit values are testable without resource exhaustion. */
export function configureSandboxResourceGroup(path, budget = DEFAULT_RESOURCE_BUDGET) {
    try {
        const required = ['cgroup.procs', 'cgroup.kill', 'memory.max', 'memory.swap.max', 'memory.oom.group', 'pids.max', 'cpu.max'];
        if (!required.every((name) => existsSync(join(path, name))))
            return false;
        writeFileSync(join(path, 'memory.max'), String(budget.memoryBytes));
        writeFileSync(join(path, 'memory.swap.max'), '0');
        writeFileSync(join(path, 'memory.oom.group'), '1');
        writeFileSync(join(path, 'pids.max'), String(budget.processes));
        writeFileSync(join(path, 'cpu.max'), RESOURCE_LIMITS.cpuQuota);
        return true;
    }
    catch {
        return false;
    }
}
/** Allocate a delegated cgroup v2 for one validation command. Returns null unless every limit is enforceable. */
export function createSandboxResourceGroup(budget = DEFAULT_RESOURCE_BUDGET) {
    if (process.platform !== 'linux' || !existsSync(join(CGROUP_ROOT, 'cgroup.controllers')))
        return null;
    let path = null;
    let created = false;
    try {
        const parent = sandboxCgroupParent();
        if (!parent)
            return null;
        path = join(parent, `evolver-validation-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
        mkdirSync(path, { mode: 0o700 });
        created = true;
        if (!configureSandboxResourceGroup(path, budget))
            throw new Error('required cgroup v2 controllers are not delegated');
        let cleaned = false;
        return {
            procsFile: join(path, 'cgroup.procs'),
            cleanup: () => {
                if (cleaned)
                    return;
                cleaned = true;
                try {
                    writeFileSync(join(path, 'cgroup.kill'), '1');
                }
                catch { /* already empty or removed */ }
                try {
                    rmdirSync(path);
                }
                catch { /* kernel may release the empty group asynchronously */ }
            },
        };
    }
    catch {
        if (path && created) {
            try {
                writeFileSync(join(path, 'cgroup.kill'), '1');
            }
            catch { /* best effort */ }
            try {
                rmdirSync(path);
            }
            catch { /* best effort */ }
        }
        return null;
    }
}
/** Join the cgroup before exec, so attacker-controlled code never runs outside the aggregate resource budget. */
export function resourceLimitedCommand(cmd, args, procsFile) {
    const setup = 'printf "%s" "$$" > "$1" || exit 126; shift; exec "$@"';
    return { cmd: SYSTEM_SH, args: ['-c', setup, 'sh', procsFile, cmd, ...args] };
}
export function sandboxResourceLimitsAvailable() {
    const group = createSandboxResourceGroup();
    if (!group)
        return false;
    group.cleanup();
    return true;
}
export function isolationCommand(bin, args, opts) {
    if (opts.readOnlyFilesystem && !opts.writableTmpDir) {
        throw new Error('read-only filesystem isolation requires writableTmpDir');
    }
    if (opts.readOnlyFilesystem && (!opts.readOnlyRoot || !opts.cwd)) {
        throw new Error('read-only filesystem isolation requires readOnlyRoot and cwd');
    }
    if (opts.privateRootFilesystem) {
        if (!opts.writableTmpDir || !opts.readOnlyRoot || !opts.cwd) {
            throw new Error('private-root filesystem isolation requires writableTmpDir, readOnlyRoot and cwd');
        }
        if (opts.readOnlyFilesystem || !privateRootPathsAllowed(opts.readOnlyRoot, opts.cwd, opts.writableTmpDir)) {
            throw new Error('private-root filesystem isolation has conflicting or unsafe paths');
        }
        return trustedValidationRuntime(PRIVATE_ROOT_GUARDIAN, [opts.javascriptRuntime && process.versions['bun'] ? 'bun' : 'native', SYSTEM_UNSHARE, '-r', '-m', '-n', '-p', '-i', '-u', '--fork', '--kill-child', '--', SYSTEM_SH, '-c',
            privateRootFilesystemSetup(RESOURCE_LIMITS.scratchBytes, TRUSTED_SYSTEM_PATH), 'sh',
            opts.writableTmpDir, opts.readOnlyRoot, opts.cwd, bin, ...args]);
    }
    const flags = ['-r'];
    if (opts.hideHomeSecrets || opts.readOnlyFilesystem)
        flags.push('-m');
    if (opts.noNetwork)
        flags.push('-n');
    if (opts.readOnlyFilesystem)
        flags.push('-p', '-i', '-u');
    if (!opts.noNetwork && !opts.hideHomeSecrets && !opts.readOnlyFilesystem)
        return { cmd: bin, args: [...args] };
    const base = [...flags, '--fork', '--kill-child', ...(opts.readOnlyFilesystem ? ['--mount-proc'] : []), '--'];
    const setup = [
        ...(opts.hideHomeSecrets && !opts.readOnlyFilesystem ? [HIDE_SECRETS_SETUP] : []),
        ...(opts.readOnlyFilesystem ? [READ_ONLY_FILESYSTEM_SETUP] : []),
        opts.readOnlyFilesystem ? DROP_NAMESPACE_PRIVILEGES : 'exec "$@"',
    ].join('; ');
    // Mount setup needs a launcher (sh runs the FIXED script then exec "$@"); net-only needs no shell.
    return opts.hideHomeSecrets || opts.readOnlyFilesystem
        ? {
            cmd: SYSTEM_UNSHARE,
            args: [...base, SYSTEM_SH, '-c', setup, 'sh', ...(opts.readOnlyFilesystem
                    ? [opts.writableTmpDir, opts.readOnlyRoot, opts.cwd]
                    : []), bin, ...(opts.readOnlyFilesystem
                    ? [opts.workloadBin ?? '/tmp/node', opts.writableReadOnlyRoot ? '1' : '0', String(opts.homeBindRoots?.length ?? 0), ...opts.homeBindRoots ?? [],
                        String(opts.homeLinks?.length ?? 0), ...opts.homeLinks?.flat() ?? []]
                    : []), ...args],
        }
        : { cmd: SYSTEM_UNSHARE, args: [...base, bin, ...args] };
}
let unshareCache;
/** Whether unprivileged user+mount+net namespaces (`unshare -r -m -n`) work here (cached) — covers both isolation modes. */
export function unshareNetAvailable() {
    if (unshareCache === undefined) {
        try {
            unshareCache = spawnSync(SYSTEM_UNSHARE, ['-r', '-m', '-n', 'true'], {
                env: { PATH: TRUSTED_SYSTEM_PATH },
                timeout: 5000,
            }).status === 0;
        }
        catch {
            unshareCache = false;
        }
    }
    return unshareCache;
}
/**
 * Package managers and test runners only run in the read-only tier, after the shared command policy accepted
 * them, and only when the toolchain resolves to locations the boundary can expose read-only.
 */
function isolatedToolchain(cmd, executable, opts, seatbelt) {
    if (validationCommandRejection(cmd) !== null)
        return 'rejected: command is outside the validation policy';
    const home = seatbelt ? accountHome() : process.env['HOME'] ?? '';
    const toolchain = resolveValidationToolchain(executable, {
        hostPath: process.env['PATH'] ?? '',
        home,
        root: opts.readOnlyRoot ?? opts.cwd ?? '',
        ...(opts.mirroredVenvRoot ? { mirroredVenvRoot: opts.mirroredVenvRoot } : {}),
        env: process.env,
    });
    if (!toolchain)
        return `rejected: ${executable} is unavailable inside the sandbox`;
    const hiddenByTmpfs = [...toolchain.readRoots, ...opts.extraReadRoots ?? [], ...toolchain.readLinks.filter((link) => !inValidationRoot(link, opts))]
        .some((root) => ['/tmp', '/run'].some((hidden) => pathIsWithin(hidden, root)));
    return !seatbelt && hiddenByTmpfs ? 'rejected: toolchain lives under a path the sandbox replaces' : toolchain;
}
function inValidationRoot(path, opts) {
    const root = opts.readOnlyRoot ?? opts.cwd;
    if (root === undefined)
        return false;
    try {
        return pathIsWithin(realpathSync(root), path);
    }
    catch {
        return false;
    }
}
function homeBindRoots(roots) {
    const home = process.env['HOME'] ?? '';
    return isAbsolute(home) ? roots.filter((root) => root !== home && pathIsWithin(home, root)) : [];
}
/** Links that disappear with HOME: those inside the checkout or a bound root stay visible through their mount. */
function homeLinks(links, boundRoots, opts) {
    const home = process.env['HOME'] ?? '';
    if (!isAbsolute(home))
        return [];
    return links
        .filter((link) => pathIsWithin(home, link) && !inValidationRoot(link, opts) && !boundRoots.some((root) => pathIsWithin(root, link)))
        .map((link) => [link, readlinkSync(link)]);
}
function scrubEnv(allow) {
    const out = {};
    for (const k of allow) {
        const v = process.env[k];
        if (v !== undefined)
            out[k] = v;
    }
    return out;
}
/** Resolve bare tools only through the same trusted PATH exposed inside the cage. */
function privateRootExecutable(executable, cwd) {
    const candidates = isAbsolute(executable)
        ? [executable]
        : executable.includes('/')
            ? [resolve(cwd, executable)]
            : TRUSTED_SYSTEM_PATH.split(':').map((directory) => join(directory, executable));
    for (const candidate of candidates) {
        try {
            if (lstatSync(realpathSync(candidate)).isFile()) {
                // Preserve the requested basename: multicall tools such as Ubuntu's
                // coreutils dispatch from argv[0], even when their canonical file is shared.
                return candidate;
            }
        }
        catch { /* try the next trusted PATH entry */ }
    }
    throw new Error('private-root executable is not a regular file on the trusted path');
}
/**
 * 终止完整的验证进程树，而不只是启动器。POSIX 启动器会独立成组，
 * 可以安全地按进程组寻址；Windows 没有可移植的 Node API，因此使用受信任的
 * System32 taskkill，并在该工具不可用时保留直接子进程兜底。
 */
function terminateProcessTree(child) {
    const pid = child.pid;
    if (pid === undefined)
        return;
    if (process.platform === 'win32') {
        const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
        const taskkill = systemRoot && isAbsolute(systemRoot)
            ? join(systemRoot, 'System32', 'taskkill.exe')
            : undefined;
        if (taskkill && existsSync(taskkill)) {
            try {
                const result = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
                    shell: false,
                    windowsHide: true,
                    stdio: 'ignore',
                    timeout: PROCESS_TREE_KILL_TIMEOUT_MS,
                });
                if (result.status === 0)
                    return;
            }
            catch {
                // 回退到下面的直接子进程终止；命令结果仍保持 fail-closed。
            }
        }
        try {
            child.kill('SIGKILL');
        }
        catch { /* 尽力终止；最终失败状态仍由 close/error 决定 */ }
        return;
    }
    // 负 PID 指向 detached 进程组；若子进程未能成为组长，下面的直接终止仍是兜底。
    try {
        process.kill(-pid, 'SIGKILL');
    }
    catch { /* 进程组不存在或已退出 */ }
    try {
        if (!child.killed)
            child.kill('SIGKILL');
    }
    catch { /* 尽力终止 */ }
}
function processTreeExists(pid) {
    try {
        process.kill(process.platform === 'win32' ? pid : -pid, 0);
        return true;
    }
    catch (error) {
        // EPERM 说明进程仍存在但当前用户暂时没有查询权限；不能把它当成已退出，
        // 否则取消结果可能在后代仍运行时提前返回。
        return error?.code === 'EPERM';
    }
}
/** 取消后短暂等待，确保后代进程不会在 runner 返回成功解析后继续存活。 */
async function waitForProcessTreeExit(pid) {
    if (pid === undefined)
        return;
    const deadline = Date.now() + PROCESS_TREE_EXIT_WAIT_MS;
    while (Date.now() < deadline && processTreeExists(pid)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}
/**
 * Build a hardened CommandRunner. The executable allowlist is the ValidationPlan's job (runValidation);
 * this only hardens how an allowed command runs.
 */
export function makeSandboxRunner(opts = {}) {
    const timeout = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const envAllow = opts.envAllowKeys ?? DEFAULT_ENV_ALLOW;
    return (cmd, signal) => new Promise((resolve) => {
        const activeSignal = signal ?? opts.signal;
        let settled = false;
        let aborted = false;
        let timedOut = false;
        let terminationStarted = false;
        let timeoutTimer;
        let removeAbortListener = () => { };
        const finish = (result) => {
            if (settled)
                return;
            settled = true;
            removeAbortListener();
            resolve(result);
        };
        const deny = (msg, code = 126) => finish({ exitCode: code, stdout: `[sandbox] ${msg}` });
        if (activeSignal?.aborted)
            return deny('cancelled', 130);
        const parsed = parseValidationInvocation(cmd);
        if (!parsed)
            return deny('invalid command syntax', 1);
        const { executable, args, env: commandEnv } = parsed;
        if (!executable)
            return deny('empty command', 1);
        if (isNodeExecutable(executable) && (args.length === 0 || (args.length === 1 && args[0] === '--'))) {
            return deny('rejected: node script is required');
        }
        if (SHELL_METACHARS.test(cmd))
            return deny('rejected: shell metacharacter (no shell is provided; split compound commands)');
        const badFlag = nodeFlagViolation(executable, args);
        if (badFlag)
            return deny(`rejected: blocked node flag ${badFlag}`);
        if (isNodeExecutable(executable)) {
            const invocation = classifyNodeValidationInvocation(executable, args);
            if (invocation.kind === 'invalid') {
                return invocation.option
                    ? deny(`rejected: unsupported node option ${invocation.option}`)
                    : deny('rejected: node script is required');
            }
        }
        if (process.platform === 'win32' && opts.readOnlyFilesystem) {
            const budget = sandboxResourceBudget(opts.resourceBudget);
            if (!opts.cwd || !opts.readOnlyRoot || !budget || validationCommandRejection(cmd) !== null
                || opts.unshareCheck?.() === false)
                return deny('rejected: Windows isolation requirements not met');
            void runWindowsSandbox(parsed, {
                root: opts.readOnlyRoot, cwd: opts.cwd, writable: opts.writableReadOnlyRoot, dependencies: opts.dependencySourceRoot,
            }, budget, timeout, activeSignal).then(finish, () => deny('Windows isolation failed'));
            return;
        }
        // macOS has no namespaces; its read-only tier is a Seatbelt profile plus a polling resource watchdog.
        const seatbelt = process.platform === 'darwin' && opts.readOnlyFilesystem === true;
        // Isolation (#26): fail-safe — if we can't actually create the namespaces, refuse rather than run un-isolated.
        if ((opts.noNetwork || opts.hideHomeSecrets || opts.readOnlyFilesystem || opts.privateRootFilesystem)
            && !(opts.unshareCheck ?? (seatbelt ? seatbeltIsolationAvailable : unshareNetAvailable))()) {
            return deny('rejected: requested namespace isolation is unavailable');
        }
        if (seatbelt && !opts.writableTmpDir)
            return deny('rejected: seatbelt isolation requires writableTmpDir');
        const tool = opts.readOnlyFilesystem && !isNodeExecutable(executable) ? isolatedToolchain(cmd, executable, opts, seatbelt) : undefined;
        if (typeof tool === 'string')
            return deny(tool);
        const readRoots = opts.extraReadRoots
            ? safeValidationReadRoots([...opts.extraReadRoots, ...tool?.readRoots ?? []], seatbelt ? accountHome() : process.env['HOME'] ?? '')
            : tool?.readRoots ?? [];
        if (!readRoots)
            return deny('rejected: a dependency root would expose a protected path');
        let privatePaths;
        if (opts.privateRootFilesystem) {
            try {
                const source = opts.readOnlyRoot ?? opts.cwd;
                if (!source || !opts.cwd || !opts.writableTmpDir)
                    return deny('rejected: private-root paths are required');
                privatePaths = { root: realpathSync(source), cwd: realpathSync(opts.cwd), scratch: realpathSync(opts.writableTmpDir) };
                if (!Object.values(privatePaths).every((path) => lstatSync(path).isDirectory())
                    || !privateRootPathsAllowed(privatePaths.root, privatePaths.cwd, privatePaths.scratch)
                    || sourceHasNestedMounts(privatePaths.root, readFileSync('/proc/self/mountinfo', 'utf8'))) {
                    return deny('rejected: private-root paths overlap or source contains nested mounts');
                }
            }
            catch {
                return deny('rejected: private-root source mount topology is unavailable');
            }
        }
        const budget = sandboxResourceBudget(opts.resourceBudget);
        if (!budget)
            return deny('rejected: resource budget is outside the allowed bounds');
        const resourceGroup = opts.resourceLimits && !seatbelt
            ? (opts.resourceGroupFactory ?? createSandboxResourceGroup)(budget)
            : null;
        if (opts.resourceLimits && !seatbelt && !resourceGroup)
            return deny('rejected: cgroup v2 resource limits are unavailable');
        const ownTemp = !opts.cwd;
        let cwd;
        try {
            cwd = privatePaths?.cwd ?? opts.cwd ?? mkdtempSync(join(tmpdir(), 'evo-sbx-'));
        }
        catch (e) {
            resourceGroup?.cleanup();
            return deny(`temp dir failed: ${e instanceof Error ? e.message : 'err'}`, 1);
        }
        let cleaned = false;
        let launcherCleanup;
        let launcherCleanupFailed = false;
        let watchdog;
        const cleanup = () => {
            if (cleaned)
                return;
            cleaned = true;
            if (timeoutTimer !== undefined)
                clearTimeout(timeoutTimer);
            removeAbortListener();
            resourceGroup?.cleanup();
            try {
                launcherCleanup?.();
            }
            catch {
                launcherCleanupFailed = true;
            }
            if (ownTemp) {
                try {
                    rmSync(cwd, { recursive: true, force: true });
                }
                catch { /* best effort */ }
            }
        };
        // Resolve 'node' to the running binary so spawn(shell:false) works on Windows too (where bare 'node' would ENOENT).
        try {
            const requestedBin = isNodeExecutable(executable) ? process.execPath : tool?.bin ?? executable;
            const bin = opts.privateRootFilesystem ? privateRootExecutable(requestedBin, cwd) : requestedBin;
            const bunInterpreter = process.versions['bun'] && isNodeExecutable(executable)
                && (opts.readOnlyFilesystem || opts.privateRootFilesystem);
            // `node script` must not acquire Bun's automatic dotenv/config/preload/install behavior.
            const workloadArgs = bunInterpreter ? ['--no-env-file', '--config=/dev/null', '--no-install', ...args] : [...tool?.argsPrefix ?? [], ...args];
            const launch = seatbelt ? seatbeltCommand(bin, workloadArgs, {
                readOnlyRoot: opts.readOnlyRoot ?? cwd,
                cwd,
                writableTmpDir: opts.writableTmpDir,
                runtime: process.execPath,
                home: accountHome(),
                readRoots,
                readLinks: tool?.readLinks ?? [],
                writableSource: opts.writableReadOnlyRoot === true,
            }, {
                cpuSeconds: timeout / 1000,
                fileSizeBytes: RESOURCE_LIMITS.scratchBytes,
                processes: opts.resourceLimits ? budget.processes : RESOURCE_BUDGET_BOUNDS.processes[1],
            }) : isolationCommand(bin, workloadArgs, {
                noNetwork: opts.noNetwork,
                hideHomeSecrets: opts.hideHomeSecrets,
                readOnlyFilesystem: opts.readOnlyFilesystem,
                privateRootFilesystem: opts.privateRootFilesystem,
                javascriptRuntime: isNodeExecutable(executable),
                writableTmpDir: privatePaths?.scratch ?? opts.writableTmpDir,
                readOnlyRoot: privatePaths?.root ?? opts.readOnlyRoot ?? cwd,
                cwd,
                ...(tool && !tool.javascriptRuntime ? { workloadBin: tool.bin } : {}),
                homeBindRoots: homeBindRoots(readRoots),
                homeLinks: homeLinks(tool?.readLinks ?? [], readRoots, opts),
                writableReadOnlyRoot: opts.writableReadOnlyRoot === true,
            });
            launcherCleanup = launch.cleanup;
            const { cmd: spawnCmd, args: spawnArgs, env: launcherEnv, cwd: launcherCwd } = launch;
            const env = scrubEnv(envAllow);
            // A compiled Bun executable needs runtime mode when acting as the selected JavaScript interpreter.
            if (bunInterpreter)
                env['BUN_BE_BUN'] = '1';
            if (opts.noNetwork || opts.hideHomeSecrets || opts.readOnlyFilesystem || opts.privateRootFilesystem || opts.resourceLimits) {
                env['PATH'] = [...tool?.pathDirs ?? [], TRUSTED_SYSTEM_PATH].join(':');
            }
            if (opts.readOnlyFilesystem || opts.privateRootFilesystem) {
                Object.assign(env, { TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp' });
            }
            Object.assign(env, launcherEnv);
            Object.assign(env, tool?.env(env['TMPDIR'] ?? tmpdir()), commandEnv);
            // Every process of this run inherits the marker, so the watchdog can still find one that left the group.
            const runId = randomUUID();
            if (seatbelt)
                env[RUN_MARKER_VAR] = runId;
            const limited = resourceGroup ? resourceLimitedCommand(spawnCmd, spawnArgs, resourceGroup.procsFile) : { cmd: spawnCmd, args: spawnArgs };
            const child = spawn(limited.cmd, limited.args, {
                shell: false,
                cwd: launcherCwd ?? cwd,
                env,
                // POSIX 依靠 detached 进程组执行整树终止；Windows 的 taskkill 直接沿父子树追踪，保持启动器附着可
                // 避免兜底终止时产生孤儿进程。
                detached: process.platform !== 'win32',
                windowsHide: true,
                stdio: [opts.readOnlyFilesystem || opts.privateRootFilesystem ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            });
            let childClosed = false;
            let limitExceeded;
            let limitDetail;
            let out = '';
            const cap = (d) => { if (out.length < MAX_OUTPUT_CHARS)
                out += String(d); };
            child.stdout?.on('data', cap);
            child.stderr?.on('data', cap);
            const complete = async (result) => {
                if (limitExceeded) {
                    const why = limitDetail ? ` (${limitDetail})` : '';
                    result = { exitCode: 137, stdout: `${result.stdout}\n[sandbox] aggregate ${limitExceeded} limit exceeded${why}`.trimStart() };
                }
                await watchdog?.stop();
                if (terminationStarted)
                    await waitForProcessTreeExit(child.pid);
                cleanup();
                finish(launcherCleanupFailed ? { exitCode: 126, stdout: '[sandbox] trusted runtime cleanup failed' } : result);
            };
            // 先注册生命周期处理器，再暴露 AbortSignal 监听器，堵住快速命令退出后 runner 尚未观察 close
            // 事件、调用方却已经 abort 的竞态窗口。
            child.on('error', (err) => {
                childClosed = true;
                void complete({ exitCode: aborted ? 130 : timedOut ? 137 : 127, stdout: `[sandbox] spawn error: ${err.message}` });
            });
            // Linux tears the namespace down when its supervisor exits; here leftover background processes would keep
            // the output pipes open, so the tree is swept as soon as the launcher exits.
            child.on('exit', () => watchdog?.terminate());
            child.on('close', (code, childSignal) => {
                childClosed = true;
                void complete({
                    exitCode: aborted ? 130 : timedOut ? 137 : code ?? (childSignal ? 137 : 1),
                    stdout: out.slice(0, MAX_OUTPUT_CHARS),
                });
            });
            const terminate = (reason) => {
                // close 事件等待继承的 stdio 句柄时，exitCode 可能已经设置。必须持续启用整树终止直到观察到
                // close，否则快速退出的启动器可能留下仍在运行的后代进程。
                if (terminationStarted || childClosed)
                    return;
                terminationStarted = true;
                aborted = reason === 'abort';
                timedOut = reason === 'timeout';
                resourceGroup?.cleanup();
                terminateProcessTree(child);
                watchdog?.terminate();
            };
            if (seatbelt && child.pid !== undefined) {
                const limits = opts.resourceLimits ? budget : { memoryBytes: Infinity, processes: Infinity };
                watchdog = watchProcessGroup(child.pid, limits, (reason, detail) => {
                    limitExceeded = reason;
                    limitDetail = detail;
                    terminate('resource');
                }, { marker: `${RUN_MARKER_VAR}=${runId}`, roots: runDirectories(cwd, opts.readOnlyRoot, opts.writableTmpDir) });
            }
            const onAbort = () => terminate('abort');
            if (activeSignal) {
                removeAbortListener = () => activeSignal.removeEventListener('abort', onAbort);
                if (activeSignal.aborted)
                    onAbort();
                else
                    activeSignal.addEventListener('abort', onAbort, { once: true });
            }
            timeoutTimer = timeout > 0 ? setTimeout(() => terminate('timeout'), timeout) : undefined;
            timeoutTimer?.unref?.();
        }
        catch (e) {
            cleanup();
            finish({ exitCode: 127, stdout: `[sandbox] spawn failed: ${e instanceof Error ? e.message : 'err'}` });
        }
    });
}