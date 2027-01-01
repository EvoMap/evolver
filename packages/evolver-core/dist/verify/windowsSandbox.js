import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync, writeSync, } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setImmediate as yieldToProxy, setTimeout as delay } from 'node:timers/promises';
import { assertWindowsFixedDrive, pinWindowsPathIdentity } from '../util/windowsPathIdentity.js';
import { safeValidationReadRoots } from './validationToolchain.js';
import { containerIdentity, launchContainer } from './windowsContainer.js';
class SnapshotTimeout extends Error {
}
function within(root, path) {
    const rel = relative(root, path);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}
// Never edit a project's DACL. Copy from pinned local directories and regular files into a fresh
// SID-specific tree. Do not follow reparse points or carry the source file's owner, ACL, or streams.
async function snapshot(id, checkout, path, deadline, signal) {
    const source = realpathSync(checkout.root);
    const dependencyRoot = checkout.dependencies && realpathSync(checkout.dependencies);
    const home = userInfo().homedir;
    if (dirname(source) === source || within(source, path) || !within(source, checkout.cwd)
        || !safeValidationReadRoots([source, ...(dependencyRoot ? [dependencyRoot] : [])], home))
        throw new Error('invalid_root');
    let bytes = 0, entries = 0;
    async function copyDependencies(from, to) {
        if (dependencyRoot && dependencyRoot !== source && existsSync(join(from, 'package.json'))
            && !existsSync(join(to, 'node_modules'))) {
            const modules = join(dependencyRoot, relative(source, from), 'node_modules');
            if (existsSync(modules)) {
                if (realpathSync(modules) !== modules || !within(dependencyRoot, modules))
                    throw new Error('unsafe_dependencies');
                const target = join(to, 'node_modules');
                id.directory(target, false);
                await copy(modules, target, true, 0, false);
            }
        }
    }
    function copyFile(from, to, info) {
        if (!info.isFile() || info.nlink !== 1n || info.size > 128n * 1024n ** 2n
            || (bytes += Number(info.size)) > 1024 ** 3)
            throw new Error('snapshot_file');
        writeFileSync(to, readFileSync(from), { flag: 'wx' });
    }
    async function checkBudget(depth) {
        signal?.throwIfAborted();
        if (performance.now() >= deadline)
            throw new SnapshotTimeout();
        if (++entries > 100000 || depth > 100)
            throw new Error('snapshot_limit');
        if (entries % 64 === 0) {
            await yieldToProxy();
            signal?.throwIfAborted();
        }
    }
    async function copy(from, to, directory, depth, project) {
        await checkBudget(depth);
        const pin = pinWindowsPathIdentity(from, directory, !directory);
        try {
            const info = lstatSync(from, { bigint: true });
            if (info.dev !== pin.dev || info.ino !== pin.ino)
                throw new Error('snapshot_changed');
            if (!directory)
                return copyFile(from, to, info);
            if (depth)
                mkdirSync(to);
            for (const entry of readdirSync(from, { withFileTypes: true })) {
                const key = entry.name.toLowerCase();
                if (key === '.git')
                    continue;
                if (entry.isSymbolicLink() || /[:\\/]|[. ]$/.test(entry.name))
                    throw new Error('snapshot_link');
                await copy(join(from, entry.name), join(to, entry.name), entry.isDirectory(), depth + 1, project && key !== 'node_modules');
            }
            if (project)
                await copyDependencies(from, to);
        }
        finally {
            pin.close();
        }
    }
    assertWindowsFixedDrive(source);
    if (dependencyRoot)
        assertWindowsFixedDrive(dependencyRoot);
    await copy(source, path, true, 0, true);
    return join(path, relative(source, checkout.cwd));
}
// Preserve the new file's private ACL and avoid buffering an entire standalone executable in the daemon.
function copyRuntime(from, to) {
    const fd = openSync(from, 'r');
    try {
        const out = openSync(to, 'wx');
        try {
            const buffer = Buffer.alloc(1024 * 1024);
            for (;;) {
                const n = readSync(fd, buffer);
                if (!n)
                    break;
                if (writeSync(out, buffer, 0, n) !== n)
                    throw new Error('incomplete_runtime');
            }
        }
        finally {
            closeSync(out);
        }
    }
    finally {
        closeSync(fd);
    }
}
// Use only local tools from the daemon's PATH. Check the resolved executable too:
// a PATH entry outside the project may be a junction pointing back into it.
function installedFile(root, name) {
    const project = realpathSync(root);
    for (const dir of process.env['PATH']?.split(';') ?? []) {
        if (!/^[A-Za-z]:[\\/]/.test(dir) || within(project, dir))
            continue;
        try {
            assertWindowsFixedDrive(dir);
            const path = realpathSync(join(dir, name));
            assertWindowsFixedDrive(path);
            if (!within(project, path) && lstatSync(path).isFile())
                return path;
        }
        catch { /* Missing or unavailable PATH entries do not mask a later local install. */ }
    }
    return undefined;
}
function runtime(id, base, env, node) {
    const bin = join(base, 'runtime');
    id.directory(bin, false);
    const bun = !node && Boolean(process.versions['bun']);
    const app = join(bin, bun ? 'bun.exe' : 'node.exe');
    // A user-local or standalone installation need not grant AppContainers access to its directory.
    if (node) {
        const pin = pinWindowsPathIdentity(node, false, true);
        try {
            copyRuntime(node, app);
        }
        finally {
            pin.close();
        }
    }
    else
        copyRuntime(process.execPath, app);
    const config = join(bin, 'empty.toml');
    if (bun) {
        writeFileSync(config, '', { flag: 'wx' });
        env['BUN_BE_BUN'] = '1';
    }
    env['PATH'] = bin + ';' + id.system;
    const prefix = bun ? ['--no-env-file', '--config=' + config, '--no-install']
        : ['--preserve-symlinks', '--preserve-symlinks-main']; // Node must not stat inaccessible ancestors.
    return { app, prefix };
}
async function tool(invocation, scope, root, deadline, signal) {
    const { executable, args } = invocation;
    const { id, base, env } = scope;
    if (executable === 'node') {
        // Bun cannot run ordinary node:test scripts. The isolation probe always uses the running binary.
        const node = process.versions['bun'] ? installedFile(root, 'node.exe') : undefined;
        const { app, prefix } = runtime(id, base, env, node);
        return { app, args: [...prefix, ...args] };
    }
    return externalTool(executable, args, scope, root, deadline, signal);
}
async function externalTool(executable, args, scope, root, deadline, signal) {
    const { id, base, env } = scope;
    const target = join(base, 'tool');
    // Global npm packages and Node are frequently installed under different PATH entries.
    // Use their JS entrypoints directly, never a .cmd or .ps1 shim.
    if (['npm', 'npx', 'pnpm', 'yarn'].includes(executable)) {
        const pkg = executable === 'npx' ? 'npm' : executable;
        const main = executable === 'pnpm' ? 'pnpm.cjs' : executable === 'yarn' ? 'yarn.js' : executable + '-cli.js';
        const entry = installedFile(root, join('node_modules', pkg, 'bin', main));
        const node = installedFile(root, 'node.exe');
        if (!entry || !node)
            throw new Error('tool_unavailable');
        const source = dirname(dirname(entry));
        if (join(source, 'bin', main) !== entry)
            throw new Error('invalid_tool_entry');
        id.directory(target, false);
        await snapshot(id, { root: source, cwd: source }, target, deadline, signal);
        const { app, prefix } = runtime(id, base, env, node);
        Object.assign(env, { PATHEXT: '.COM;.EXE;.BAT;.CMD', npm_config_offline: 'true', npm_config_audit: 'false',
            npm_config_update_notifier: 'false', NODE_OPTIONS: '--preserve-symlinks --preserve-symlinks-main' });
        if (executable === 'pnpm') {
            env['npm_config_manage_package_manager_versions'] = 'false';
            // pnpm resolves TEMP and the checkout during startup. Node's JS realpath stats
            // the drive root, inaccessible to this SID. For paths inside this private tree
            // use Node's native resolver. Do not preload the shim in project subprocesses.
            // Windows Server 2022 refuses even that one to an AppContainer. The snapshot holds no links, so an
            // existing path is then already its own real path. The SID still bounds every access.
            const preload = join(dirname(app), 'pnpm-paths.cjs');
            writeFileSync(preload, [
                "const fs = require('node:fs'), path = require('node:path');",
                "const realpath = fs.realpathSync, root = path.dirname(__dirname);",
                "fs.realpathSync = (p, options) => {",
                "  if (typeof p === 'string') {",
                "    const rel = path.relative(root, p);",
                "    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {",
                "      try { return realpath.native(p, options); } catch (error) {",
                "        if (!['EPERM', 'EACCES'].includes(error.code)) throw error;",
                "        fs.lstatSync(p);",
                "        return path.resolve(p);",
                "      }",
                "    }",
                "  }",
                "  return realpath(p, options);",
                "};",
                "fs.realpathSync.native = realpath.native;",
            ].join('\n'), { flag: 'wx' });
            prefix.push('--require', preload);
        }
        return { app, args: [...prefix, join(target, 'bin', main), ...args] };
    }
    const app = installedFile(root, (executable === 'pytest' ? 'python' : executable) + '.exe');
    if (!app)
        throw new Error('tool_unavailable');
    Object.assign(env, { PATH: dirname(app) + ';' + id.system, GOPROXY: 'off', GOTOOLCHAIN: 'local', GOTELEMETRY: 'off',
        CARGO_NET_OFFLINE: 'true', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTEST_ADDOPTS: '-p no:cacheprovider' });
    return { app, args: executable === 'pytest' ? ['-m', 'pytest', ...args] : args };
}
// Termination is asynchronous on Windows. The image section can remain mapped briefly even
// after the Job reports zero active processes; release the runtime before removing the tree.
function removeTree(base) {
    const deadline = performance.now() + 2500;
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
        try {
            rmSync(base, { recursive: true, force: true });
            return;
        }
        catch (error) {
            if (performance.now() >= deadline || !['EBUSY', 'EACCES', 'EPERM', 'ENOTEMPTY'].includes(error.code ?? ''))
                throw error;
            Atomics.wait(sleep, 0, 0, 25);
        }
    }
}
function prepare(variables, writable) {
    const temp = realpathSync(tmpdir());
    assertWindowsFixedDrive(temp);
    const base = mkdtempSync(join(temp, 'evo-check-'));
    const tree = join(base, 'tree'), scratch = join(base, 'scratch');
    let identity;
    let processOwner;
    const dispose = () => {
        try {
            processOwner?.dispose();
        }
        finally {
            try {
                identity?.dispose();
            }
            finally {
                removeTree(base);
            }
        }
    };
    try {
        const id = identity = containerIdentity();
        id.directory(tree, writable);
        id.directory(scratch, true);
        mkdirSync(join(scratch, 'Packages', id.name, 'AC', 'Temp'), { recursive: true });
        const env = {
            ...variables, HOME: scratch, USERPROFILE: scratch, LOCALAPPDATA: scratch, APPDATA: scratch,
            TEMP: scratch, TMP: scratch, SystemRoot: dirname(id.system), windir: dirname(id.system), ComSpec: join(id.system, 'cmd.exe'),
        };
        function launch(resolved, cwd, budget) {
            processOwner = launchContainer({ ...resolved, sid: id.sid, cwd, env, budget });
            return processOwner.poll;
        }
        function scrub(text) {
            return text.split(tree + sep).join('./').split(tree).join('.').split(base).join('<sandbox>')
                .split(tree.replaceAll(sep, '/')).join('.').split(base.replaceAll(sep, '/')).join('<sandbox>');
        }
        return { id, base, tree, env, launch, dispose, scrub };
    }
    catch (error) {
        dispose();
        throw error;
    }
}
function probe() {
    const scope = prepare({}, false);
    try {
        const { base, tree, env, id } = scope;
        // Fixed probe, no project input. Both a writable checkout and a readable sibling are failures.
        writeFileSync(join(base, 'private'), 'denied');
        writeFileSync(join(tree, 'probe.cjs'), [
            "const fs = require('node:fs');",
            "fs.writeFileSync(require('node:os').tmpdir() + '/ok', 'ok');",
            "for (const test of [() => fs.writeFileSync('bad','bad'), () => fs.readFileSync('../private')]) {",
            "  try { test(); process.exit(1); } catch (e) { if (!['EACCES','EPERM'].includes(e.code)) throw e; }",
            "}", "console.log('isolated');",
        ].join('\n'));
        const { app, prefix } = runtime(id, base, env);
        const poll = scope.launch({ app, args: [...prefix, 'probe.cjs'] }, tree, { processes: 16, memoryBytes: 1024 ** 3 });
        // The five seconds bound the fixed probe process. Copying a standalone executable
        // on a busy disk can already take that long. Project checks keep their end-to-end budget.
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
            const row = poll(10);
            if (row)
                return row.exitCode === 0 && row.stdout.trim() === 'isolated';
        }
        return false;
    }
    finally {
        scope.dispose();
    }
}
let available = false;
export function windowsIsolationAvailable() {
    if (available)
        return true;
    try {
        available = probe();
    }
    catch {
        return false;
    }
    return available;
}
export async function runWindowsSandbox(invocation, checkout, budget, timeout, signal) {
    try {
        const deadline = performance.now() + timeout;
        const child = prepare(invocation.env, Boolean(checkout.writable));
        try {
            const cwd = await snapshot(child.id, checkout, child.tree, deadline, signal);
            const resolved = await tool(invocation, child, checkout.root, deadline, signal);
            await yieldToProxy();
            signal?.throwIfAborted();
            if (performance.now() >= deadline)
                return { exitCode: 124, stdout: '[sandbox] setup timeout' };
            const poll = child.launch(resolved, cwd, budget);
            while (performance.now() < deadline) {
                if (signal?.aborted)
                    return { exitCode: 130, stdout: '[sandbox] cancelled' };
                const row = poll(0);
                if (row)
                    return { exitCode: row.exitCode, stdout: child.scrub(row.stdout) };
                await delay(10);
            }
            return { exitCode: 124, stdout: '[sandbox] timeout' };
        }
        finally {
            child.dispose();
        }
    }
    catch (error) {
        if (signal?.aborted && error === signal.reason)
            return { exitCode: 130, stdout: '[sandbox] cancelled' };
        if (error instanceof SnapshotTimeout)
            return { exitCode: 124, stdout: '[sandbox] setup timeout' };
        return { exitCode: 126, stdout: '[sandbox] Windows isolation failed' };
    }
}