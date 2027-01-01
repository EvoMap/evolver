import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { events, exec, util } from '@evomap/evolver-core';
import { loadEnvFileFromEnv } from '@evomap/evolver-mcp';
import { canExecuteQueue, parseAutoExecClaim } from './autoexec.js';
import { readAutoExecConfig } from './autoexecConfig.js';
import { HUB_QUEUE_PREFIX } from './taskCommitments.js';
const usage = [
    'evolver queue <clean|restore|retry-failed> [--home <autoexec-dir>] [--apply]',
    'Preview by default. Stop autoexec and local producers before applying.',
    'clean moves pending local tasks to paused/. restore puts them back.',
    'retry-failed requeues unambiguous local failures. Check prior side effects before applying.',
    'No agent runs here. Hub claims, bound, refused and uncertain work are excluded.',
].join('\n') + '\n';
function directory(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat)
        return false;
    if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('unsafe queue directory');
    return true;
}
function record(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)
        return;
    const raw = readFileSync(path, 'utf8');
    try {
        const value = JSON.parse(raw);
        if (value && typeof value === 'object' && !Array.isArray(value))
            return value;
    }
    catch { /* A partial producer write is not a maintenance candidate. */ }
    return;
}
function localRepo(path, id) {
    const task = record(path);
    if (!task || task['id'] !== id || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id)
        || id.toLowerCase().startsWith(HUB_QUEUE_PREFIX)
        || 'generation' in task || 'execution_binding' in task || 'hubTaskId' in task
        || typeof task['repo'] !== 'string' || !isAbsolute(task['repo'])
        || typeof task['target'] !== 'string' || typeof task['expectedEffect'] !== 'string'
        || !Array.isArray(task['signals']) || !task['signals'].every(s => typeof s === 'string'))
        return;
    return task['repo'];
}
function pendingClaims(home) {
    const busy = new Set();
    for (const dir of ['inflight', 'receipts']) {
        const path = join(home, dir);
        if (!directory(path))
            continue;
        for (const file of readdirSync(path)) {
            const claim = parseAutoExecClaim(file.toLowerCase());
            if (claim)
                busy.add(claim.originalName);
        }
    }
    return busy;
}
function retryFilter(home, entries) {
    const paused = join(home, 'paused');
    const refused = join(home, 'refused');
    directory(paused);
    directory(refused);
    const config = readAutoExecConfig(home);
    // A reused filename can pair the latest verdict with an older task. Never guess which failed.
    const reused = new Set(entries.flatMap(file => {
        const archive = file.toLowerCase();
        if (!archive.startsWith('task-'))
            return [];
        const claim = parseAutoExecClaim(archive.slice('task-'.length));
        if (!claim)
            return [];
        // A normal ID can contain "--". Its own payload or verdict is not a second filing of the suffix.
        const entry = record(join(home, 'done', file));
        const original = file.slice('task-'.length);
        if (entry?.['id'] === original.slice(0, -5)
            && record(join(home, 'done', original))?.['taskId'] === entry['id'])
            return [];
        if (entry?.['taskId'] === file.slice(0, -5) && !('id' in entry))
            return [];
        return [claim.originalName];
    }));
    return (name, id, repo) => {
        const verdict = record(join(home, 'done', name));
        return verdict?.['status'] === 'failed' && verdict['taskId'] === id
            && !('generation' in verdict || 'binding_digest' in verdict || 'run_id' in verdict || 'execution_terminal' in verdict)
            && !reused.has(name.toLowerCase()) && !lstatSync(join(refused, name), { throwIfNoEntry: false })
            && !lstatSync(join(paused, name), { throwIfNoEntry: false })
            && canExecuteQueue(config.runner) && config.allowedRoots.some(root => exec.isWithinRoot(repo, root));
    };
}
function maintain(home, command, apply) {
    const retry = command === 'retry-failed';
    const prefix = retry ? 'task-' : '';
    const source = join(home, command === 'clean' ? 'tasks' : retry ? 'done' : 'paused');
    const dest = join(home, command === 'clean' ? 'paused' : 'tasks');
    const result = { command, apply, eligible: [], moved: 0, skipped: 0 };
    if (!directory(source))
        return result;
    const entries = readdirSync(source);
    const busy = pendingClaims(home);
    const eligible = retry ? retryFilter(home, entries) : () => true;
    let ready = directory(dest);
    // A verdict may itself start with "task-". Count it only when it has a matching payload.
    const files = new Set(entries);
    for (const name of entries.filter(f => f.endsWith('.json') && (!retry || files.has(prefix + f)))) {
        const id = name.slice(0, -5);
        const from = join(source, prefix + name);
        const to = join(dest, name);
        const repo = localRepo(from, id);
        if (!repo || busy.has(name.toLowerCase()) || lstatSync(to, { throwIfNoEntry: false }) || !eligible(name, id, repo)) {
            result.skipped++;
            continue;
        }
        result.eligible.push(id);
        if (!apply)
            continue;
        if (!ready) {
            mkdirSync(dest, { mode: 0o700 });
            ready = true;
        }
        // Exclusive publication never replaces a new filing. Interrupted moves leave a detectable multi-link file.
        linkSync(from, to);
        unlinkSync(from);
        result.moved++;
    }
    return result;
}
function parseArgs(argv) {
    const [command, ...args] = argv;
    let home;
    let apply = false;
    if (!command || !['clean', 'restore', 'retry-failed'].includes(command))
        return;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--apply' && !apply)
            apply = true;
        else if (args[i] === '--home' && home === undefined && args[i + 1]?.trim() && !args[i + 1].startsWith('-'))
            home = args[++i];
        else
            return;
    }
    return { command, home, apply };
}
export async function runQueue(argv) {
    if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
        process.stdout.write(usage);
        return 0;
    }
    const parsed = parseArgs(argv);
    if (!parsed) {
        process.stderr.write(usage);
        return 2;
    }
    const { home, command, apply } = parsed;
    if (!home && loadEnvFileFromEnv(process.env).error) {
        process.stderr.write('evolver queue: env_file_unavailable\n');
        return 1;
    }
    const base = resolve(home ?? join(events.evomapHome(), 'autoexec'));
    const lock = join(base, 'autoexec.lock');
    try {
        if (!directory(base))
            throw new Error('missing home');
        const owner = apply ? util.acquireLock(lock, { maxTries: 2, waitMs: 0 }) : undefined;
        let released = true;
        try {
            process.stdout.write(JSON.stringify(maintain(base, command, apply)) + '\n');
        }
        finally {
            if (owner)
                released = util.releaseLock(lock, owner).released;
        }
        if (!released)
            throw new Error('lock release failed');
        return 0;
    }
    catch {
        process.stderr.write('evolver queue: check the queue directory and stop autoexec before applying. Inspect files before retrying.\n');
        return 1;
    }
}