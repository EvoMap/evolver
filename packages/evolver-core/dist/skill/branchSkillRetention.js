import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { assertAssetStoreDirectory, assertAssetStoreDirectoryIdentity, captureAssetStoreDirectoryIdentity, ensureAssetStoreDirectory, readUtf8Regular, replaceUtf8Durable, withAssetStoreLock, } from '../assetstore/assetStoreStorage.js';
import { PowerShellWindowsAclOps } from '../hub/windowsPrivateAcl.js';
import { pinWindowsPathIdentity } from '../util/windowsPathIdentity.js';
import { captureRetirement, removeRetiredTree, retirementSchema, skillDigestPattern } from './branchSkillCleanup.js';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const DIRECTORY_IDENTITY = /^\d+:\d+:\d+$/;
const installIntentSchema = z.strictObject({
    id: z.string().regex(ID),
    stage: z.string().regex(/^\.staging-[a-zA-Z0-9]{6}$/),
    directoryIdentity: z.string().regex(DIRECTORY_IDENTITY),
    digest: z.string().regex(skillDigestPattern),
});
const registrySchema = z.strictObject({
    schema: z.literal(1),
    generation: z.number().int().nonnegative(),
    current: z.string().regex(ID),
    versions: z.record(z.string().regex(ID), z.strictObject({
        digest: z.string().regex(skillDigestPattern),
        directoryIdentity: z.string().regex(DIRECTORY_IDENTITY),
        supersededAt: z.number().int().nonnegative().nullable(),
        leases: z.array(z.string().regex(ID)),
        retirement: retirementSchema.optional(),
    })),
});
function sourceKey(ref) {
    return createHash('sha256').update(JSON.stringify([ref.repo, ref.path, ref.branch])).digest('hex');
}
function present(path) {
    try {
        lstatSync(path);
        return true;
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}
function checkPosixParents(path) {
    const uid = process.getuid();
    for (;;) {
        const stat = lstatSync(path);
        const trustedSticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
        if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || ((stat.mode & 0o022) !== 0 && !trustedSticky)) {
            throw new Error('skill_lease_parent_untrusted');
        }
        const parent = dirname(path);
        if (parent === path)
            return;
        path = parent;
    }
}
function privateBranchDirectoryExists(path, create, windows) {
    if (create) {
        try {
            mkdirSync(path, { mode: 0o700 });
            windows?.securePrivateDirectory(path);
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
    }
    else if (!present(path))
        return false;
    assertAssetStoreDirectory(path);
    if (!windows) {
        const stat = lstatSync(path);
        if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
            throw new Error('skill_lease_group_untrusted');
    }
    return true;
}
function branchDirectory(root, key, create) {
    // Keep every bare-path install in the original namespace. Only opted-in branch copies are registered here.
    if (create)
        ensureAssetStoreDirectory(root);
    else if (!present(root))
        return null;
    assertAssetStoreDirectory(root);
    const physicalRoot = realpathSync.native(root);
    const namespace = join(physicalRoot, '.leased-branches-v1');
    const group = join(namespace, key);
    const windows = process.platform === 'win32' ? new PowerShellWindowsAclOps({ redactDiagnostics: true }) : undefined;
    if (!windows)
        checkPosixParents(physicalRoot);
    if (!privateBranchDirectoryExists(namespace, create, windows))
        return null;
    if (create && !present(group))
        windows?.assertPrivateDirectory(namespace);
    if (!privateBranchDirectoryExists(group, create, windows))
        return null;
    windows?.assertPrivateDirectory(group);
    return group;
}
function directoryIdentity(path) {
    const { dev, ino, birthtimeNs } = captureAssetStoreDirectoryIdentity(path);
    return `${dev}:${ino}:${birthtimeNs}`;
}
function readRegistry(group) {
    const raw = readUtf8Regular(join(group, 'versions.json'), MAX_REGISTRY_BYTES);
    if (raw === null)
        return null;
    const state = registrySchema.parse(JSON.parse(raw));
    if (!state.versions[state.current] || Object.entries(state.versions).some(([id, version]) => (id === state.current) !== (version.supersededAt === null)))
        throw new Error('skill_lease_registry_invalid');
    return state;
}
function withRegistry(group, action) {
    const identity = captureAssetStoreDirectoryIdentity(group);
    const checkGroup = () => assertAssetStoreDirectoryIdentity(group, identity);
    const pin = process.platform === 'win32' ? pinWindowsPathIdentity(group, true) : undefined;
    const operation = {};
    try {
        withAssetStoreLock(join(group, '.lock'), () => {
            checkGroup();
            const write = (name, next) => {
                const encoded = JSON.stringify(next);
                if (Buffer.byteLength(encoded) > MAX_REGISTRY_BYTES)
                    throw new Error('skill_lease_registry_capacity');
                replaceUtf8Durable(join(group, name), encoded, { expectedDirectory: identity });
            };
            const value = action(readRegistry(group), {
                save: (next) => write('versions.json', next),
                writeIntent: (intent) => write('installing.json', intent),
                checkGroup,
            });
            operation.completed = { value };
        });
    }
    catch (error) {
        operation.failure = error;
    }
    try {
        pin?.close();
    }
    catch (error) {
        operation.failure ??= error;
    }
    if (!operation.completed)
        throw operation.failure;
    return { value: operation.completed.value, cleanupPending: operation.failure !== undefined };
}
function recoverInstall(group, state, access, readInstalled) {
    const raw = readUtf8Regular(join(group, 'installing.json'), MAX_REGISTRY_BYTES);
    const pending = installIntentSchema.nullable().parse(raw === null ? null : JSON.parse(raw));
    if (!pending)
        return;
    const stage = join(group, pending.stage);
    const registered = state?.versions[pending.id];
    if (registered) {
        if (registered.directoryIdentity !== pending.directoryIdentity || registered.digest !== pending.digest || present(stage)) {
            throw new Error('skill_lease_install_intent_changed');
        }
    }
    else {
        removeAbandonedInstall(group, stage, pending, access.checkGroup, readInstalled);
    }
    access.writeIntent(null);
}
function removeAbandonedInstall(group, stage, pending, checkGroup, readInstalled) {
    const final = join(group, pending.id);
    checkGroup();
    if (present(final)) {
        if (present(stage) || directoryIdentity(final) !== pending.directoryIdentity || !captureRetirement(final, pending.digest, readInstalled)) {
            throw new Error('skill_lease_install_intent_changed');
        }
        checkGroup();
        if (directoryIdentity(final) !== pending.directoryIdentity)
            throw new Error('skill_lease_install_intent_changed');
        renameSync(final, stage);
    }
    if (!present(stage))
        return;
    checkGroup();
    if (directoryIdentity(stage) !== pending.directoryIdentity)
        throw new Error('skill_lease_install_intent_changed');
    // Only this unreturned staging directory belongs to the interrupted writer.
    rmSync(stage, { recursive: true });
}
function reapVersion(group, id, version, access, readInstalled, checkpoint) {
    const path = join(group, id);
    const retired = join(group, `.retired-${id}`);
    access.checkGroup();
    const live = present(path);
    if (live && present(retired))
        return 'kept';
    const target = live ? path : retired;
    if (!present(target))
        return 'removed';
    if (directoryIdentity(target) !== version.directoryIdentity)
        return 'kept';
    if (live || !version.retirement) {
        const witness = captureRetirement(target, version.digest, readInstalled);
        if (!witness)
            return live ? 'kept' : 'pending';
        version.retirement = witness;
        checkpoint();
    }
    access.checkGroup();
    if (directoryIdentity(target) !== version.directoryIdentity)
        return 'kept';
    if (live)
        renameSync(path, retired);
    access.checkGroup();
    if (directoryIdentity(retired) !== version.directoryIdentity)
        return 'kept';
    return removeRetiredTree(retired, version.retirement, readInstalled) ? 'removed' : 'pending';
}
function pruneAfterCommit(group, state, now, access, readInstalled) {
    let changed = false;
    let pending = false;
    const checkpoint = () => access.save(state);
    for (const [id, version] of Object.entries(state.versions)) {
        if (version.supersededAt === null || now - version.supersededAt < RETENTION_MS || version.leases.length)
            continue;
        try {
            const result = reapVersion(group, id, version, access, readInstalled, checkpoint);
            if (result === 'pending')
                pending = true;
            if (result !== 'removed')
                continue;
            delete state.versions[id];
            changed = true;
        }
        catch {
            pending = true;
        }
    }
    // The lease has already committed. A failed prune checkpoint must not lose the caller's lease token.
    try {
        if (changed)
            checkpoint();
    }
    catch {
        return true;
    }
    return pending;
}
function clearCompletedIntent(writeIntent, reused) {
    if (reused)
        return false;
    try {
        writeIntent(null);
        return false;
    }
    catch {
        return true;
    }
}
function reserveReader(prior, id, digest, time) {
    const lease = randomUUID();
    const state = prior ?? { schema: 1, generation: 0, current: id, versions: {} };
    const previous = state.versions[state.current];
    if (state.current !== id && previous)
        previous.supersededAt = time;
    // Even a same-content fetch is a newer branch observation.
    state.generation++;
    state.current = id;
    const version = state.versions[id] ?? { digest, directoryIdentity: '0:0:0', supersededAt: null, leases: [] };
    version.leases.push(lease);
    state.versions[id] = version;
    // Reserve space for the real directory identity before making a new copy.
    if (Buffer.byteLength(JSON.stringify(state)) + 64 > MAX_REGISTRY_BYTES)
        throw new Error('skill_lease_registry_capacity');
    return { lease, state, version };
}
export function prepareBranchSkill(root, ref, now, readInstalled) {
    const key = sourceKey(ref);
    const existingGroup = branchDirectory(root, key, false);
    const existingIdentity = existingGroup ? directoryIdentity(existingGroup) : null;
    const observed = existingGroup ? withRegistry(existingGroup, (state) => state?.generation ?? 0) : undefined;
    if (observed?.cleanupPending)
        throw new Error('skill_lease_admission_cleanup_pending');
    const generation = observed?.value ?? 0;
    return (skill, materialize) => {
        const group = branchDirectory(root, key, true);
        if (existingIdentity !== null && directoryIdentity(group) !== existingIdentity)
            throw new Error('skill_lease_group_changed');
        const outcome = withRegistry(group, (prior, access) => {
            const { save, writeIntent, checkGroup } = access;
            recoverInstall(group, prior, access, readInstalled);
            const current = prior?.versions[prior.current];
            if (prior && prior.generation !== generation && current?.digest !== skill.sha256) {
                return { ok: false, message: 'branch skill changed during install; retry to resolve the current version' };
            }
            // A retired copy can be in partial cleanup. Only reuse the active verified copy.
            const reuse = current?.digest === skill.sha256 && present(join(group, prior.current));
            const id = reuse ? prior.current : randomUUID();
            const path = join(group, id);
            if (reuse) {
                if (directoryIdentity(path) !== current.directoryIdentity)
                    return { ok: false, message: 'current branch skill directory changed' };
            }
            else if (present(path)) {
                throw new Error('skill_lease_copy_already_exists');
            }
            const time = now();
            const { lease, state, version } = reserveReader(prior, id, skill.sha256, time);
            checkGroup();
            const installed = materialize(path, (stage) => {
                checkGroup();
                writeIntent({ id, stage: basename(stage), directoryIdentity: directoryIdentity(stage), digest: skill.sha256 });
            });
            if (!installed.ok)
                return installed;
            version.directoryIdentity = directoryIdentity(path);
            save(state);
            const cleanupPending = pruneAfterCommit(group, state, time, access, readInstalled);
            const intentPending = clearCompletedIntent(writeIntent, reuse);
            return { ok: true, value: { ...installed.value, leaseId: `${key}.${lease}`, ...(cleanupPending || intentPending ? { cleanupPending: true } : {}) } };
        });
        if (outcome.value.ok && outcome.cleanupPending)
            outcome.value.value.cleanupPending = true;
        return outcome.value;
    };
}
/** A caller releases its own handle after finishing all reads. A lease has no time-based expiry. */
export function releaseBranchSkillLease(root, leaseId, readInstalled, now) {
    const [key, lease, extra] = leaseId.split('.');
    if (!key || !skillDigestPattern.test(key) || !lease || !ID.test(lease) || extra !== undefined)
        throw new Error('invalid_skill_lease_id');
    const group = branchDirectory(root, key, false);
    if (!group)
        return { released: false };
    const outcome = withRegistry(group, (state, access) => {
        const version = state && Object.values(state.versions).find((item) => item.leases.includes(lease));
        if (state && version) {
            version.leases = version.leases.filter((id) => id !== lease);
            access.save(state);
        }
        const released = Boolean(version);
        try {
            recoverInstall(group, state, access, readInstalled);
        }
        catch {
            return { released, pending: true };
        }
        return { released, pending: state ? pruneAfterCommit(group, state, now(), access, readInstalled) : false };
    });
    return { released: outcome.value.released, ...(outcome.cleanupPending || outcome.value.pending ? { cleanupPending: true } : {}) };
}