import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
const LOCK_STALE_MS = 30_000;
function assertNotSymlink(path) {
    try {
        if (lstatSync(path).isSymbolicLink())
            throw new Error(`refusing to write through symlink: ${path}`);
    }
    catch (err) {
        if (err.code !== 'ENOENT')
            throw err;
    }
}
export function writePrivateFile(path, content, deps) {
    const mkdir = deps.mkdir ?? ((p, o) => { mkdirSync(p, o); });
    mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (deps.writeFile) {
        deps.writeFile(path, content, { encoding: 'utf8', mode: 0o600, flag: 'w' });
        return;
    }
    assertNotSymlink(path);
    const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
        writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        try {
            chmodSync(tmp, 0o600);
        }
        catch { /* Windows NTFS ignores POSIX chmod */ }
        renameSync(tmp, path);
    }
    catch (err) {
        try {
            rmSync(tmp, { force: true });
        }
        catch { /* ignore */ }
        throw err;
    }
}
export function acquirePhubLock(activeEnvPath, deps) {
    if (deps.writeFile)
        return { ok: true, release: () => { } };
    const lockPath = join(dirname(activeEnvPath), 'phub.lock');
    const ownerToken = `${process.pid}:${randomBytes(8).toString('hex')}`;
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = openSync(lockPath, 'wx', 0o600);
            try {
                writeSync(fd, ownerToken, undefined, 'utf8');
            }
            finally {
                closeSync(fd);
            }
            return {
                ok: true,
                release: () => {
                    try {
                        if (readFileSync(lockPath, 'utf8') === ownerToken)
                            rmSync(lockPath, { force: true });
                    }
                    catch { /* ignore */ }
                },
            };
        }
        catch (err) {
            if (err.code !== 'EEXIST')
                return { ok: false, error: `failed to acquire phub lock: ${String(err)}` };
            try {
                if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
                    rmSync(lockPath, { force: true });
                    continue;
                }
            }
            catch {
                continue;
            }
            return { ok: false, error: 'another `evolver phub` operation is already in progress; retry in a moment' };
        }
    }
    return { ok: false, error: 'another `evolver phub` operation is already in progress; retry in a moment' };
}
export function restoreFileBackup(path, backup, deps) {
    const removeFile = deps.removeFile ?? ((p) => { rmSync(p, { force: true }); });
    try {
        if (backup.existed)
            writePrivateFile(path, backup.content ?? '', deps);
        else
            removeFile(path);
        return true;
    }
    catch {
        return false;
    }
}
export function writeAtomicPair(writes, deps) {
    const exists = deps.exists ?? existsSync;
    const readFile = deps.readFile ?? ((p) => readFileSync(p, 'utf8'));
    const backups = new Map();
    const done = [];
    for (const w of writes) {
        const existed = exists(w.path);
        backups.set(resolve(w.path), { existed, ...(existed ? { content: readFile(w.path) } : {}) });
    }
    try {
        for (const w of writes) {
            writePrivateFile(w.path, w.content, deps);
            done.push(resolve(w.path));
        }
        return { ok: true, backups };
    }
    catch (err) {
        for (const w of [...writes].reverse()) {
            const key = resolve(w.path);
            const b = backups.get(key);
            if (b && (b.existed || done.includes(key)))
                restoreFileBackup(w.path, b, deps);
        }
        return { ok: false, error: `phub init failed to write file: ${err instanceof Error ? err.message : String(err)}` };
    }
}
export function safePurgeDir(dir, removeDir) {
    if (!dir)
        return {};
    try {
        removeDir(dir);
        return { purgedDir: dir };
    }
    catch (err) {
        return { purgeWarning: `could not purge ${dir}: ${err instanceof Error ? err.message : String(err)}` };
    }
}