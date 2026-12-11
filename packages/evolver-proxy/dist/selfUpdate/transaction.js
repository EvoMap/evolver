import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, fstatSync, watch } from 'node:fs';
import { chmod, link, lstat, mkdir, open, realpath, rename, rm, writeFile, } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { assetstore, ops, util } from '@evomap/evolver-core';
import { resolveSelfUpdateTarget } from './releaseBinary.js';
import { SELF_UPDATE_FAILURE_CODES, SelfUpdateFailureError, selfUpdateFailure } from './failureCodes.js';
import { bindWindowsManagedExecutable, prepareWindowsExecutableSwap, resolveWindowsUpdaterPaths, } from './windowsUpdater.js';
const execFileAsync = promisify(execFile);
const JOURNAL_SCHEMA_VERSION = 2;
const MAX_JOURNAL_BYTES = 64 * 1024;
const MAX_RECOVERY_ATTEMPTS = 2;
const STAGED_BINARY_PREFLIGHT_TIMEOUT_MS = 15_000;
const UNIX_CONTROLLER_DIRECTORY = 'unix-controller';
const UNIX_CONTROLLER_NAME = 'evolver-recovery-controller';
const WINDOWS_CONTROLLER_DIRECTORY = 'windows-controller';
const WINDOWS_CONTROLLER_NAME = 'evolver-recovery-controller.exe';
function bootstrapClaimOwnershipReceiptPath(claimPath) {
    const canonical = resolve(claimPath);
    const claimName = basename(canonical);
    if (!/\.bootstrap-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.claim$/i
        .test(claimName)) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'bootstrap_controller_claim_has_no_transaction_owner');
    }
    return join(dirname(canonical), `${claimName.slice(0, -'.claim'.length)}.rollback`);
}
async function syncDirectoryDurably(path) {
    let handle;
    try {
        handle = await open(path, constants.O_RDONLY);
        await handle.sync();
    }
    catch (error) {
        if (isErrno(error, 'EINVAL'))
            return;
        if (process.platform === 'win32' && (isErrno(error, 'EPERM') || isErrno(error, 'EACCES')))
            return;
        throw error;
    }
    finally {
        await handle?.close().catch(() => { });
    }
}
export async function inspectDurableSelfUpdate(options) {
    const paths = await resolveTransactionPaths(options, false);
    if (!paths)
        return { outcome: 'none' };
    await assertStateRootIdentity(paths);
    const loadedJournal = await readJournal(paths.journal);
    await assertStateRootIdentity(paths);
    if (!loadedJournal)
        return { outcome: 'none' };
    const journal = await bindJournalToTarget(paths, loadedJournal);
    const terminal = recoveryResultForTerminal(journal);
    if (terminal)
        return terminal;
    return recoveryResult(journal, 'pending_health');
}
export async function resolveStableUnixRecoveryControllerPath(options) {
    assertUnixControllerPlatform(options.platform ?? process.platform);
    const configuredTargetPath = resolveSelfUpdateTarget(options).path;
    const targetPath = await canonicalLogicalTargetPath(configuredTargetPath);
    const configuredStateDir = nonBlank(options.stateDir) ?? nonBlank(options.env?.['EVOLVER_SELF_UPDATE_STATE_DIR']);
    return stableUnixRecoveryControllerPathForTarget(targetPath, configuredStateDir);
}
export function stableUnixRecoveryControllerPathForTarget(targetPath, stateDir) {
    const root = resolve(nonBlank(stateDir) ?? join(dirname(resolve(targetPath)), '.evolver-update'));
    return join(root, UNIX_CONTROLLER_DIRECTORY, UNIX_CONTROLLER_NAME);
}
/**
 * Installs an executable copy outside the mutable target path. The transaction
 * lock and the existing no-follow file primitives keep service installation
 * from racing an update or copying through a symlink.
 */
export async function provisionStableUnixRecoveryController(options) {
    assertUnixControllerPlatform(options.platform ?? process.platform);
    const paths = await resolveTransactionPaths(options, true);
    const controllerDirectory = join(paths.stateRoot, UNIX_CONTROLLER_DIRECTORY);
    const controllerPath = join(controllerDirectory, UNIX_CONTROLLER_NAME);
    const configuredControllerPath = join(paths.root, UNIX_CONTROLLER_DIRECTORY, UNIX_CONTROLLER_NAME);
    const configuredTemporaryPath = options.artifactClaimPath
        ?? join(dirname(configuredControllerPath), `.${UNIX_CONTROLLER_NAME}.${randomBytes(8).toString('hex')}.tmp`);
    if (dirname(resolve(configuredTemporaryPath)) !== dirname(configuredControllerPath)) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unix_controller_claim_outside_directory');
    }
    const temporaryPath = join(controllerDirectory, basename(configuredTemporaryPath));
    const ownershipReceiptPath = options.replaceExisting === false && options.artifactClaimPath !== undefined
        ? bootstrapClaimOwnershipReceiptPath(temporaryPath)
        : undefined;
    if (ownershipReceiptPath && !options.onArtifactPublished) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'bootstrap_controller_claim_has_no_durable_owner_callback');
    }
    const owner = await acquireLock(paths.lock, options.pid ?? process.pid, undefined, paths.stateRootIdentity);
    const notifyPublished = () => observeArtifactPublicationAliases(paths, () => options.onArtifactPublished?.(configuredControllerPath, configuredTemporaryPath));
    let temporaryWritten = false;
    let retainClaimOnFailure = options.replaceExisting === false && options.artifactClaimPath !== undefined;
    try {
        await assertStateRootIdentity(paths);
        const loadedJournal = await readJournal(paths.journal);
        await assertStateRootIdentity(paths);
        if (loadedJournal) {
            const journal = await bindJournalToTarget(paths, loadedJournal);
            if (!isTerminal(journal.stage) || journal.stage === 'rollback_failed') {
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, `controller_install_pending_${journal.stage}`);
            }
        }
        await ensureSecureDirectory(paths.stateRoot);
        await ensureSecureDirectory(controllerDirectory);
        if (options.replaceExisting === false) {
            try {
                await lstat(controllerPath);
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, `bootstrap_controller_already_exists:${controllerPath}`);
            }
            catch (error) {
                if (!isErrno(error, 'ENOENT'))
                    throw error;
            }
        }
        const targetStat = await assertRegularNonSymlink(paths.targetPath, 'target');
        const targetIdentity = { dev: targetStat.dev, ino: targetStat.ino, birthtimeNs: targetStat.birthtimeNs };
        const targetBytes = await readRegularFile(paths.targetPath, targetIdentity);
        await writeExclusiveFile(temporaryPath, targetBytes, 0o700, ownershipReceiptPath
            ? {
                ownershipReceiptPath,
                onClaimCreated: notifyPublished,
            }
            : undefined);
        temporaryWritten = true;
        await assertSameFileIdentity(paths.targetPath, targetIdentity);
        if (options.replaceExisting === false) {
            await link(temporaryPath, controllerPath);
            await syncDirectoryDurably(controllerDirectory);
            await notifyPublished();
            if (ownershipReceiptPath) {
                await rm(ownershipReceiptPath, { force: true });
                await syncDirectoryDurably(controllerDirectory);
            }
            await rm(temporaryPath, { force: true });
            await syncDirectoryDurably(controllerDirectory);
            retainClaimOnFailure = false;
        }
        else {
            await rename(temporaryPath, controllerPath);
            await syncDirectoryDurably(controllerDirectory);
        }
        await chmod(controllerPath, 0o700);
        await assertStateRootAlias(paths);
        return controllerPath;
    }
    finally {
        if (!retainClaimOnFailure && temporaryWritten) {
            try {
                await assertStateRootIdentity(paths);
                if (ownershipReceiptPath)
                    await rm(ownershipReceiptPath, { force: true });
                await assertStateRootIdentity(paths);
                await rm(temporaryPath, { force: true });
            }
            catch { /* Never clean a replacement state tree after a failed publication. */ }
        }
        await releaseLock(paths.lock, owner).catch(() => { });
    }
}
export async function bindStableUnixRecoveryController(options, processExecPath) {
    assertUnixControllerPlatform(options.platform ?? process.platform);
    const paths = await resolveTransactionPaths(options, false);
    if (!paths) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'unix_controller_state_missing');
    }
    const controllerPath = join(paths.stateRoot, UNIX_CONTROLLER_DIRECTORY, UNIX_CONTROLLER_NAME);
    await assertRegularNonSymlink(controllerPath, 'unix_controller');
    await assertRegularNonSymlink(paths.targetPath, 'target');
    const [actualController, expectedController] = await Promise.all([
        realpath(processExecPath),
        realpath(controllerPath),
    ]);
    if (actualController !== expectedController) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unix_controller_exec_mismatch');
    }
    return { controllerPath: expectedController, targetPath: paths.targetPath };
}
export async function bindStableWindowsRecoveryController(options, processExecPath) {
    if ((options.platform ?? process.platform) !== 'win32') {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'windows_controller_unsupported_platform');
    }
    const paths = await resolveTransactionPaths(options, false);
    if (!paths) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'windows_controller_state_missing');
    }
    await assertRegularNonSymlink(paths.targetPath, 'target');
    const boundController = await bindWindowsManagedExecutable({
        stateDir: paths.stateRoot,
        executablePath: processExecPath,
        relativePath: [WINDOWS_CONTROLLER_DIRECTORY, WINDOWS_CONTROLLER_NAME],
        label: 'windows_controller',
        platform: 'win32',
    });
    return {
        controllerPath: boundController.executablePath,
        stateDir: boundController.stateDir,
        targetPath: paths.targetPath,
    };
}
export function stableWindowsRecoveryControllerPathForStateDir(stateDir) {
    return join(resolve(stateDir), WINDOWS_CONTROLLER_DIRECTORY, WINDOWS_CONTROLLER_NAME);
}
/**
 * Provision or refresh the long-lived controller while it is not running.
 * Service installation stops the Scheduled Task before calling this command;
 * each self-update only replaces the separate windows-updater worker path.
 */
export async function provisionStableWindowsRecoveryController(options, processExecPath) {
    if ((options.platform ?? process.platform) !== 'win32') {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'windows_controller_unsupported_platform');
    }
    const paths = await resolveTransactionPaths(options, true);
    const controllerDirectory = join(paths.stateRoot, WINDOWS_CONTROLLER_DIRECTORY);
    const controllerPath = stableWindowsRecoveryControllerPathForStateDir(paths.stateRoot);
    const configuredControllerPath = stableWindowsRecoveryControllerPathForStateDir(paths.root);
    const configuredTemporaryPath = options.artifactClaimPath ?? join(dirname(configuredControllerPath), `.${WINDOWS_CONTROLLER_NAME}.${randomBytes(8).toString('hex')}.tmp`);
    if (dirname(resolve(configuredTemporaryPath)) !== dirname(configuredControllerPath)) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'windows_controller_claim_outside_directory');
    }
    const temporaryPath = join(controllerDirectory, basename(configuredTemporaryPath));
    const ownershipReceiptPath = options.replaceExisting === false && options.artifactClaimPath !== undefined
        ? bootstrapClaimOwnershipReceiptPath(temporaryPath)
        : undefined;
    if (ownershipReceiptPath && !options.onArtifactPublished) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'bootstrap_windows_controller_claim_has_no_durable_owner_callback');
    }
    const owner = await acquireLock(paths.lock, options.pid ?? process.pid, undefined, paths.stateRootIdentity);
    const notifyPublished = () => observeArtifactPublicationAliases(paths, () => options.onArtifactPublished?.(configuredControllerPath, configuredTemporaryPath));
    let temporaryWritten = false;
    let retainClaimOnFailure = options.replaceExisting === false && options.artifactClaimPath !== undefined;
    try {
        await assertStateRootIdentity(paths);
        const loadedJournal = await readJournal(paths.journal);
        await assertStateRootIdentity(paths);
        if (loadedJournal) {
            const journal = await bindJournalToTarget(paths, loadedJournal);
            if (!isTerminal(journal.stage) || journal.stage === 'rollback_failed') {
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, `windows_controller_install_pending_${journal.stage}`);
            }
        }
        const [actualSource, expectedSource] = await Promise.all([
            realpath(processExecPath),
            realpath(paths.targetPath),
        ]);
        if (normalizeCanonicalSelfUpdateTargetPath(actualSource, 'win32')
            !== normalizeCanonicalSelfUpdateTargetPath(expectedSource, 'win32')) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'windows_controller_source_mismatch');
        }
        await ensureSecureDirectory(paths.stateRoot);
        await ensureSecureDirectory(controllerDirectory);
        if (options.replaceExisting === false) {
            try {
                await lstat(controllerPath);
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, `bootstrap_windows_controller_already_exists:${controllerPath}`);
            }
            catch (error) {
                if (!isErrno(error, 'ENOENT'))
                    throw error;
            }
        }
        const targetStat = await assertRegularNonSymlink(paths.targetPath, 'target');
        const targetIdentity = { dev: targetStat.dev, ino: targetStat.ino, birthtimeNs: targetStat.birthtimeNs };
        const targetBytes = await readRegularFile(paths.targetPath, targetIdentity);
        await writeExclusiveFile(temporaryPath, targetBytes, 0o700, ownershipReceiptPath
            ? {
                ownershipReceiptPath,
                onClaimCreated: notifyPublished,
            }
            : undefined);
        temporaryWritten = true;
        await assertSameFileIdentity(paths.targetPath, targetIdentity);
        if (options.replaceExisting !== false) {
            try {
                await assertRegularNonSymlink(controllerPath, 'windows_controller');
                await rm(controllerPath);
            }
            catch (error) {
                if (!isErrno(error, 'ENOENT'))
                    throw error;
            }
        }
        if (options.replaceExisting === false) {
            await link(temporaryPath, controllerPath);
            await syncDirectoryDurably(controllerDirectory);
            await notifyPublished();
            if (ownershipReceiptPath) {
                await rm(ownershipReceiptPath, { force: true });
                await syncDirectoryDurably(controllerDirectory);
            }
            await rm(temporaryPath, { force: true });
            await syncDirectoryDurably(controllerDirectory);
            retainClaimOnFailure = false;
        }
        else {
            await rename(temporaryPath, controllerPath);
            await syncDirectoryDurably(controllerDirectory);
        }
        await chmod(controllerPath, 0o700);
        await assertStateRootAlias(paths);
        return controllerPath;
    }
    finally {
        if (!retainClaimOnFailure && temporaryWritten) {
            try {
                await assertStateRootIdentity(paths);
                if (ownershipReceiptPath)
                    await rm(ownershipReceiptPath, { force: true });
                await assertStateRootIdentity(paths);
                await rm(temporaryPath, { force: true });
            }
            catch { /* Never clean a replacement state tree after a failed publication. */ }
        }
        await releaseLock(paths.lock, owner).catch(() => { });
    }
}
export async function beginDurableSelfUpdate(targetVersion, options) {
    const paths = await resolveTransactionPaths(options, true);
    const owner = await acquireLock(paths.lock, options.pid ?? process.pid, options.beforeStaleLockReclaim, paths.stateRootIdentity);
    const now = options.now ?? (() => new Date());
    let journal;
    let released = false;
    try {
        await assertStateRootIdentity(paths);
        const loadedExisting = await readJournal(paths.journal);
        await assertStateRootIdentity(paths);
        const existing = loadedExisting ? await bindJournalToTarget(paths, loadedExisting) : undefined;
        if (existing?.stage === 'rollback_failed') {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.ROLLBACK_FAILED, 'pending_rollback_failed');
        }
        if (existing && !isTerminal(existing.stage)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, `pending_${existing.stage}`);
        }
        await assertStateRootIdentity(paths);
        await ensureSecureDirectory(paths.stateRoot);
        await assertStateRootIdentity(paths);
        await ensureSecureDirectory(paths.staging);
        await assertStateRootIdentity(paths);
        await ensureSecureDirectory(paths.backups);
        await assertStateRootIdentity(paths);
        if (existing)
            await rm(paths.journal, { force: true });
        await assertStateRootIdentity(paths);
        const transactionId = `${Date.now()}-${randomBytes(8).toString('hex')}`;
        const createdAt = now().toISOString();
        journal = {
            schema_version: JOURNAL_SCHEMA_VERSION,
            transaction_id: transactionId,
            stage: 'preparing',
            from_version: options.currentVersion,
            target_version: targetVersion,
            platform: options.platform ?? process.platform,
            arch: options.arch ?? process.arch,
            installing_pid: options.pid ?? process.pid,
            created_at: createdAt,
            updated_at: createdAt,
            recovery_attempts: 0,
            target_path: await canonicalLogicalTargetPath(paths.targetPath),
            configured_target_path: paths.configuredTargetPath,
        };
        await assertStateRootIdentity(paths);
        await writeJournal(paths.journal, journal);
        await assertStateRootIdentity(paths);
        const persist = async (stage, patch = {}) => {
            journal = { ...journal, ...patch, stage, updated_at: now().toISOString() };
            await assertStateRootIdentity(paths);
            await writeJournal(paths.journal, journal);
            await assertStateRootIdentity(paths);
            return journal;
        };
        const rollback = async (failureCode) => {
            if (!journal)
                return;
            const result = await rollbackJournal(paths, persist, failureCode, options);
            if (result.outcome === 'blocked') {
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.ROLLBACK_FAILED, failureCode);
            }
        };
        return {
            async adoptDownloaded(download) {
                await assertStateRootIdentity(paths);
                const stagedName = `${journal.transaction_id}.staged`;
                const managedPath = join(paths.staging, stagedName);
                await moveRegularFile(download.stagedPath, managedPath, 0o700);
                await persist('downloaded', { staged_name: stagedName });
                return { ...download, stagedPath: managedPath };
            },
            async markVerified(artifacts) {
                if (!journal?.staged_name)
                    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'staging_missing');
                if (artifacts.length !== 1) {
                    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'staged_artifact_count_invalid');
                }
                const artifact = artifacts[0];
                const verifiedSha256 = artifact.sha256?.toLowerCase()
                    ?? (artifact.bytes ? createHash('sha256').update(artifact.bytes).digest('hex') : undefined);
                if (!verifiedSha256 || !/^[0-9a-f]{64}$/.test(verifiedSha256)) {
                    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'staged_artifact_digest_missing');
                }
                await persist('verified', { verified_sha256: verifiedSha256 });
            },
            async install() {
                await assertStateRootIdentity(paths);
                if (!journal?.staged_name || !journal.verified_sha256 || journal.stage !== 'verified') {
                    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'install_before_verified');
                }
                const stagedPath = join(paths.staging, journal.staged_name);
                try {
                    await preflightManagedStagedBinary(stagedPath, journal.target_version, options.stagedBinaryProbe);
                }
                catch (error) {
                    await persist('rolled_back', { failure_code: SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION });
                    await cleanupTransactionFiles(paths, journal);
                    throw error;
                }
                await assertStateRootIdentity(paths);
                const backupName = `${journal.transaction_id}.backup`;
                const backupPath = join(paths.backups, backupName);
                const targetStat = await assertRegularNonSymlink(paths.targetPath, 'target');
                const targetIdentity = { dev: targetStat.dev, ino: targetStat.ino, birthtimeNs: targetStat.birthtimeNs };
                const targetMode = Number(targetStat.mode) & 0o777;
                await copyRegularFile(paths.targetPath, backupPath, targetMode, targetIdentity);
                await persist('backed_up', { backup_name: backupName });
                if ((options.platform ?? process.platform) === 'win32') {
                    try {
                        const stagedBytes = await readRegularFile(stagedPath);
                        const stagedSha256 = createHash('sha256').update(stagedBytes).digest('hex');
                        if (stagedSha256 !== journal.verified_sha256) {
                            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'staged_artifact_changed_after_verification');
                        }
                        // Persist intent before publishing pending.json. A crash before
                        // publication restarts the untouched old target; a crash after
                        // publication lets the stable controller run the worker and complete the swap.
                        await persist('install_pending');
                        await prepareWindowsExecutableSwap({
                            operation: 'install',
                            targetPath: paths.targetPath,
                            stagedPath,
                            expectedStagedSha256: journal.verified_sha256,
                            backupPath,
                            stateDir: paths.stateRoot,
                            platform: 'win32',
                        });
                        return;
                    }
                    catch (error) {
                        await persist('rolled_back', { failure_code: SELF_UPDATE_FAILURE_CODES.COPY_FAILED });
                        await cleanupTransactionFiles(paths, journal);
                        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.COPY_FAILED, errorCode(error), { cause: error });
                    }
                }
                const installTmp = join(dirname(paths.targetPath), `.${journal.transaction_id}.evolver-install`);
                try {
                    const stagedBytes = await readRegularFile(stagedPath);
                    const stagedSha256 = createHash('sha256').update(stagedBytes).digest('hex');
                    if (stagedSha256 !== journal.verified_sha256) {
                        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'staged_artifact_changed_after_verification');
                    }
                    await writeExclusiveFile(installTmp, stagedBytes, targetMode);
                    await assertSameFileIdentity(paths.targetPath, targetIdentity);
                    await rename(installTmp, paths.targetPath);
                    await persist('installed');
                }
                catch (error) {
                    await rm(installTmp, { force: true }).catch(() => { });
                    await rollback(SELF_UPDATE_FAILURE_CODES.COPY_FAILED);
                    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.COPY_FAILED, errorCode(error), { cause: error });
                }
            },
            async markRestartRequested() {
                if (journal?.stage !== 'installed' && journal?.stage !== 'install_pending') {
                    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'restart_before_install');
                }
                await persist('restarted');
            },
            async abort(failureCode) {
                if (!journal)
                    return;
                await persist('rolled_back', { failure_code: failureCode });
                await cleanupTransactionFiles(paths, journal);
            },
            rollback,
            async release() {
                if (released)
                    return;
                await releaseLock(paths.lock, owner);
                released = true;
            },
        };
    }
    catch (error) {
        await releaseLock(paths.lock, owner).catch(() => { });
        throw error;
    }
}
export async function recoverDurableSelfUpdate(options) {
    const paths = await resolveTransactionPaths(options, false);
    if (!paths)
        return { outcome: 'none' };
    const owner = await acquireLock(paths.lock, options.pid ?? process.pid, options.beforeStaleLockReclaim, paths.stateRootIdentity);
    const now = options.now ?? (() => new Date());
    try {
        await assertStateRootIdentity(paths);
        const loadedJournal = await readJournal(paths.journal);
        await assertStateRootIdentity(paths);
        if (!loadedJournal)
            return { outcome: 'none' };
        const boundJournal = await bindJournalToTarget(paths, loadedJournal);
        await assertStateRootIdentity(paths);
        await options.beforeJournalMutation?.();
        await assertStateRootIdentity(paths);
        let journal = boundJournal;
        const persist = async (stage, patch = {}) => {
            journal = { ...journal, ...patch, stage, updated_at: now().toISOString() };
            await assertStateRootIdentity(paths);
            await writeJournal(paths.journal, journal);
            await assertStateRootIdentity(paths);
            return journal;
        };
        const terminal = recoveryResultForTerminal(journal);
        if (terminal) {
            if (terminal.outcome !== 'blocked')
                await cleanupTransactionFiles(paths, journal);
            return terminal;
        }
        if (journal.stage === 'preparing' || journal.stage === 'downloaded' || journal.stage === 'verified') {
            await persist('rolled_back', { failure_code: 'interrupted_before_install' });
            await cleanupTransactionFiles(paths, journal);
            return recoveryResult(journal, 'rolled_back');
        }
        if (journal.stage === 'backed_up') {
            if (journal.platform === 'win32') {
                await persist('rolled_back', { failure_code: 'interrupted_before_install' });
                await cleanupTransactionFiles(paths, journal);
                return recoveryResult(journal, 'rolled_back');
            }
            return rollbackJournal(paths, persist, journal.failure_code ?? 'interrupted_before_install', options);
        }
        if (journal.stage === 'rolling_back' || journal.stage === 'rollback_pending') {
            return rollbackJournal(paths, persist, journal.failure_code ?? 'interrupted_before_install', options);
        }
        if (journal.stage === 'install_pending') {
            return {
                ...recoveryResult(journal, 'blocked'),
                failureCode: 'windows_install_not_applied',
            };
        }
        const attempts = journal.recovery_attempts + 1;
        await persist(journal.stage === 'health_check_pending' ? 'health_check_pending' : 'restarted', {
            recovery_attempts: attempts,
        });
        const readBack = options.readBackVersion ?? readInstalledVersion;
        let installedVersion;
        if (attempts <= MAX_RECOVERY_ATTEMPTS) {
            try {
                installedVersion = ops.normalizeConcreteVersion(await readBack(paths.targetPath));
            }
            catch {
                installedVersion = undefined;
            }
        }
        if (installedVersion === ops.normalizeConcreteVersion(journal.target_version)) {
            await persist('health_check_pending');
            return recoveryResult(journal, 'pending_health');
        }
        if (installedVersion === ops.normalizeConcreteVersion(journal.from_version)) {
            await persist('rolled_back', { failure_code: journal.failure_code ?? SELF_UPDATE_FAILURE_CODES.READ_BACK_FAILED });
            await cleanupTransactionFiles(paths, journal);
            return recoveryResult(journal, 'rolled_back');
        }
        return rollbackJournal(paths, persist, SELF_UPDATE_FAILURE_CODES.READ_BACK_FAILED, options);
    }
    finally {
        await releaseLock(paths.lock, owner).catch(() => { });
    }
}
export async function markWindowsInstallApplied(options) {
    return mutateRecoveredTransaction(options, async (paths, journal, persist) => {
        if (journal.platform !== 'win32' || journal.stage !== 'install_pending' || !journal.verified_sha256) {
            return {
                ...recoveryResult(journal, 'blocked'),
                failureCode: 'windows_install_not_applied',
            };
        }
        const targetSha256 = createHash('sha256').update(await readRegularFile(paths.targetPath)).digest('hex');
        if (targetSha256 !== journal.verified_sha256) {
            return {
                ...recoveryResult(journal, 'blocked'),
                failureCode: 'windows_install_not_applied',
            };
        }
        journal = await persist('restarted');
        return recoveryResult(journal, 'pending_health');
    });
}
export async function confirmDurableSelfUpdate(options) {
    return mutateRecoveredTransaction(options, async (paths, journal, persist) => {
        const terminal = recoveryResultForTerminal(journal);
        if (terminal)
            return terminal;
        if (journal.stage !== 'health_check_pending') {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, `confirm_before_health_check:${journal.stage}`);
        }
        journal = await persist('confirmed');
        await cleanupTransactionFiles(paths, journal);
        await syncCommittedMigrationTargetIdentity(options.env ?? process.env, paths.targetPath, journal.target_version);
        return recoveryResult(journal, 'confirmed');
    });
}
export async function rollbackDurableSelfUpdate(options, failureCode) {
    return mutateRecoveredTransaction(options, async (paths, journal, persist) => {
        const terminal = recoveryResultForTerminal(journal);
        if (terminal)
            return terminal;
        return rollbackJournal(paths, persist, failureCode, options);
    });
}
async function mutateRecoveredTransaction(options, mutate) {
    const paths = await resolveTransactionPaths(options, false);
    if (!paths)
        return { outcome: 'none' };
    const owner = await acquireLock(paths.lock, options.pid ?? process.pid, options.beforeStaleLockReclaim, paths.stateRootIdentity);
    const now = options.now ?? (() => new Date());
    try {
        await assertStateRootIdentity(paths);
        const loadedJournal = await readJournal(paths.journal);
        await assertStateRootIdentity(paths);
        if (!loadedJournal)
            return { outcome: 'none' };
        const boundJournal = await bindJournalToTarget(paths, loadedJournal);
        await assertStateRootIdentity(paths);
        await options.beforeJournalMutation?.();
        await assertStateRootIdentity(paths);
        let journal = boundJournal;
        const persist = async (stage, patch = {}) => {
            journal = { ...journal, ...patch, stage, updated_at: now().toISOString() };
            await assertStateRootIdentity(paths);
            await writeJournal(paths.journal, journal);
            await assertStateRootIdentity(paths);
            return journal;
        };
        return await mutate(paths, journal, persist);
    }
    finally {
        await releaseLock(paths.lock, owner).catch(() => { });
    }
}
async function rollbackJournal(paths, persist, failureCode, options) {
    const current = await readJournal(paths.journal);
    if (!current)
        return { outcome: 'none' };
    const boundCurrent = await bindJournalToTarget(paths, current);
    if (boundCurrent.platform === 'win32') {
        return prepareWindowsRollback(paths, boundCurrent, persist, failureCode, options);
    }
    let journal = await persist('rolling_back', { failure_code: failureCode });
    let alreadyRestored = false;
    try {
        await restoreBackup(paths, journal, true);
    }
    catch (error) {
        alreadyRestored = isErrno(error, 'ENOENT')
            && await targetMatchesVersion(paths.targetPath, journal.from_version, options.readBackVersion);
        if (!alreadyRestored) {
            journal = await persist('rollback_failed', { failure_code: SELF_UPDATE_FAILURE_CODES.ROLLBACK_FAILED });
            return recoveryResult(journal, 'blocked');
        }
    }
    journal = await persist('rolled_back', { failure_code: failureCode });
    await cleanupTransactionFiles(paths, journal);
    return recoveryResult(journal, 'rolled_back', !alreadyRestored);
}
async function prepareWindowsRollback(paths, current, persist, failureCode, options) {
    const pendingPath = resolveWindowsUpdaterPaths(paths.stateRoot).pendingPath;
    let pendingExists = await regularFileExists(pendingPath);
    if ((current.stage === 'install_pending' || current.stage === 'restarted') && pendingExists) {
        const targetStillMatchesBackup = await targetMatchesBackup(paths, current);
        await removeRegularWindowsPending(paths.stateRoot);
        pendingExists = false;
        if (targetStillMatchesBackup) {
            const cancelled = await persist('rolled_back', { failure_code: failureCode });
            await cleanupTransactionFiles(paths, cancelled);
            return recoveryResult(cancelled, 'rolled_back');
        }
    }
    let journal = current.stage === 'rollback_pending'
        ? current
        : await persist('rollback_pending', { failure_code: failureCode });
    if (await targetMatchesVersion(paths.targetPath, journal.from_version, options.readBackVersion)) {
        try {
            await removeRegularWindowsPending(paths.stateRoot);
        }
        catch {
            journal = await persist('rollback_failed', { failure_code: SELF_UPDATE_FAILURE_CODES.ROLLBACK_FAILED });
            return recoveryResult(journal, 'blocked');
        }
        journal = await persist('rolled_back', { failure_code: failureCode });
        await cleanupTransactionFiles(paths, journal);
        return recoveryResult(journal, 'rolled_back');
    }
    if (!journal.backup_name) {
        journal = await persist('rollback_failed', { failure_code: SELF_UPDATE_FAILURE_CODES.ROLLBACK_FAILED });
        return recoveryResult(journal, 'blocked');
    }
    if (!pendingExists) {
        try {
            await prepareWindowsExecutableSwap({
                operation: 'rollback',
                targetPath: paths.targetPath,
                backupPath: join(paths.backups, journal.backup_name),
                stateDir: paths.stateRoot,
                helperSourcePath: options.processExecPath ?? process.execPath,
                platform: 'win32',
            });
        }
        catch {
            journal = await persist('rollback_failed', { failure_code: SELF_UPDATE_FAILURE_CODES.ROLLBACK_FAILED });
            return recoveryResult(journal, 'blocked');
        }
    }
    return recoveryResult(journal, 'rollback_pending', true);
}
async function removeRegularWindowsPending(stateDir) {
    const pendingPath = resolveWindowsUpdaterPaths(stateDir).pendingPath;
    try {
        const info = await lstat(pendingPath);
        if (info.isSymbolicLink() || !info.isFile()) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_windows_updater_pending');
        }
        await rm(pendingPath);
    }
    catch (error) {
        if (!isErrno(error, 'ENOENT'))
            throw error;
    }
}
async function regularFileExists(path) {
    try {
        const info = await lstat(path);
        if (info.isSymbolicLink() || !info.isFile()) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_windows_updater_pending');
        }
        return true;
    }
    catch (error) {
        if (isErrno(error, 'ENOENT'))
            return false;
        throw error;
    }
}
async function targetMatchesVersion(targetPath, expectedVersion, readBackVersion) {
    try {
        const actual = ops.normalizeConcreteVersion(await (readBackVersion ?? readInstalledVersion)(targetPath));
        return actual === ops.normalizeConcreteVersion(expectedVersion);
    }
    catch {
        return false;
    }
}
async function targetMatchesBackup(paths, journal) {
    if (!journal.backup_name)
        return false;
    try {
        const [targetBytes, backupBytes] = await Promise.all([
            readRegularFile(paths.targetPath),
            readRegularFile(join(paths.backups, journal.backup_name)),
        ]);
        return targetBytes.equals(backupBytes);
    }
    catch {
        return false;
    }
}
function recoveryResultForTerminal(journal) {
    if (journal.stage === 'confirmed')
        return recoveryResult(journal, 'confirmed');
    if (journal.stage === 'rolled_back')
        return recoveryResult(journal, 'rolled_back');
    if (journal.stage === 'rollback_failed')
        return recoveryResult(journal, 'blocked');
    return undefined;
}
function recoveryResult(journal, outcome, restartRequired = false) {
    return {
        outcome,
        stage: journal.stage,
        targetVersion: journal.target_version,
        fromVersion: journal.from_version,
        ...(restartRequired ? { restartRequired: true } : {}),
        ...(journal.failure_code ? { failureCode: journal.failure_code } : {}),
    };
}
async function resolveTransactionPaths(options, create) {
    let configuredTargetPath;
    try {
        configuredTargetPath = resolveSelfUpdateTarget(options).path;
    }
    catch (error) {
        if (!create)
            return undefined;
        throw error;
    }
    const logicalTargetPath = resolve(configuredTargetPath);
    const normalizedConfiguredTargetPath = normalizeCanonicalSelfUpdateTargetPath(logicalTargetPath);
    const targetPath = create
        ? await canonicalLogicalTargetPath(logicalTargetPath)
        : logicalTargetPath;
    const configuredStateDir = nonBlank(options.stateDir) ?? nonBlank(options.env?.['EVOLVER_SELF_UPDATE_STATE_DIR']);
    // Keep the default state location tied to the configured spelling. The
    // journal itself binds mutations to the canonical target, while this path
    // preserves discovery of state created through a symlinked launcher path.
    const root = resolve(configuredStateDir ?? join(dirname(logicalTargetPath), '.evolver-update'));
    const stateRoot = await directoryCreationPath(root, true);
    if (create) {
        await ensureStateRootForLock(stateRoot);
    }
    else {
        try {
            await assertDirectoryNonSymlink(root);
            await assertDirectoryNonSymlink(stateRoot);
        }
        catch (error) {
            if (isErrno(error, 'ENOENT'))
                return undefined;
            throw error;
        }
    }
    const stateRootIdentity = await readDirectoryIdentity(stateRoot);
    await assertStateRootAlias({ root, stateRoot, stateRootIdentity });
    return {
        configuredTargetPath: normalizedConfiguredTargetPath,
        targetPath,
        root,
        stateRoot,
        stateRootIdentity,
        journal: join(stateRoot, 'journal.json'),
        lock: join(stateRoot, 'update.lock'),
        staging: join(stateRoot, 'staging'),
        backups: join(stateRoot, 'backups'),
    };
}
function nonBlank(value) {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}
function assertUnixControllerPlatform(platform) {
    if (platform === 'win32') {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unix_controller_unsupported_platform');
    }
}
async function readDirectoryIdentity(path) {
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_state_directory');
    }
    return { dev: info.dev, ino: info.ino };
}
async function assertDirectoryIdentity(path, expected) {
    let current;
    try {
        current = await readDirectoryIdentity(path);
    }
    catch (error) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_root_changed', { cause: error });
    }
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_root_changed');
    }
}
async function assertStateRootIdentity(paths) {
    await assertDirectoryIdentity(paths.stateRoot, paths.stateRootIdentity);
}
async function captureArtifactAliasWitness(path) {
    const info = await lstat(path, { bigint: true });
    return {
        path, dev: info.dev, ino: info.ino, ctimeNs: info.ctimeNs, mtimeNs: info.mtimeNs,
        resolvedPath: normalizeCanonicalSelfUpdateTargetPath(await realpath(path)),
    };
}
async function captureArtifactAliasWitnesses(paths) {
    const names = new Set([paths.stateRoot]);
    for (let path = dirname(paths.root);;) {
        const info = await lstat(path);
        // Sibling BootstrapJournal writes are legitimate callback work. Observe the
        // bound root and actual links, not unrelated changes to their parent entries.
        if (info.isSymbolicLink())
            names.add(path);
        const parent = dirname(path);
        if (parent === path)
            break;
        path = parent;
    }
    return Promise.all([...names].map(captureArtifactAliasWitness));
}
function kernelAliasFailure(cause) {
    return selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, cause instanceof util.DarwinVnodeWitnessError && cause.code === 'changed'
        ? 'state_alias_changed_during_callback' : 'state_alias_observation_unconfirmed', { cause });
}
function observeKernelAliases(aliases) {
    let kernel;
    try {
        kernel = util.createDarwinVnodeWitness(aliases);
    }
    catch (cause) {
        throw kernelAliasFailure(cause);
    }
    const assertUnchanged = () => {
        try {
            kernel.assertUnchanged();
        }
        catch (cause) {
            throw kernelAliasFailure(cause);
        }
    };
    return {
        checkpoint: assertUnchanged,
        settle: assertUnchanged,
        close: async () => {
            try {
                kernel.close();
                return [];
            }
            catch (cause) {
                return [kernelAliasFailure(cause)];
            }
        },
    };
}
async function watchAliasNames(aliases) {
    const watchers = [];
    const observationFailures = [];
    let renamed = false, uncertain = false;
    const close = async () => {
        const failures = [], pending = [];
        for (const { watcher, closed } of watchers) {
            try {
                watcher.close();
                pending.push(closed);
            }
            catch (error) {
                failures.push(error);
            }
        }
        await Promise.all(pending);
        return [...observationFailures, ...failures];
    };
    try {
        for (const alias of aliases) {
            const name = basename(alias.path);
            const watcher = watch(dirname(alias.path), { persistent: false }, (event, file) => {
                if (file === null) {
                    uncertain = true;
                    return;
                }
                const current = String(file);
                if (event === 'rename' && (process.platform === 'win32' ? current.toLowerCase() === name.toLowerCase() : current === name))
                    renamed = true;
            });
            const closed = new Promise(resolve => {
                watcher.once('close', resolve);
                watcher.on('error', cause => {
                    uncertain = true;
                    observationFailures.push(selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_alias_observation_unconfirmed', { cause }));
                    // Node closes a failed native watcher without emitting its close event.
                    resolve();
                });
            });
            watchers.push({ watcher, closed });
        }
    }
    catch (error) {
        throwAliasObservationOutcome({ failed: true, error }, await close());
        throw error;
    }
    return {
        checkpoint: () => undefined,
        settle: () => {
            if (renamed)
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_alias_changed_during_callback');
            if (uncertain)
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_alias_observation_unconfirmed');
        },
        close,
    };
}
function throwAliasObservationOutcome(outcome, failures) {
    if (outcome.failed && !failures.length)
        throw outcome.error;
    if (outcome.failed) {
        const primary = outcome.error;
        const combined = new AggregateError([primary, ...failures], 'state_alias_observation_and_cleanup_failed', { cause: primary });
        // Keep the primary wire classification while retaining every original failure without mutating its cause.
        if (primary instanceof SelfUpdateFailureError)
            throw selfUpdateFailure(primary.failureCode, primary.message, { cause: combined });
        throw combined;
    }
    if (failures.length === 1)
        throw failures[0];
    if (failures.length)
        throw new AggregateError(failures, 'state_alias_observation_cleanup_failed');
}
async function observeArtifactPublicationAliases(paths, callback) {
    const aliases = await captureArtifactAliasWitnesses(paths);
    const observer = process.platform === 'darwin' ? observeKernelAliases(aliases) : await watchAliasNames(aliases);
    let outcome = { failed: false };
    try {
        // Observe only the bound names: legitimate sibling journal writes do not invalidate the callback.
        await assertStateRootAlias(paths);
        await assertArtifactAliasWitnesses(aliases);
        observer.checkpoint();
        await callback();
        await assertStateRootAlias(paths);
        await assertArtifactAliasWitnesses(aliases);
        observer.checkpoint();
        // Retain the original event-loop drain; Darwin queries the real kernel queue without a timed wait.
        await new Promise(resolve => setImmediate(resolve));
        observer.settle();
    }
    catch (error) {
        outcome = { failed: true, error };
    }
    throwAliasObservationOutcome(outcome, await observer.close());
}
async function assertArtifactAliasWitnesses(expected) {
    for (const witness of expected) {
        const current = await captureArtifactAliasWitness(witness.path);
        if (current.dev !== witness.dev || current.ino !== witness.ino || current.ctimeNs !== witness.ctimeNs
            || current.mtimeNs !== witness.mtimeNs || current.resolvedPath !== witness.resolvedPath) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_alias_changed_during_callback');
        }
    }
}
async function assertStateRootAlias(paths) {
    await assertStateRootIdentity(paths);
    if (normalizeCanonicalSelfUpdateTargetPath(await realpath(paths.root))
        !== normalizeCanonicalSelfUpdateTargetPath(await realpath(paths.stateRoot))) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_parent_changed');
    }
    await assertStateRootIdentity(paths);
}
async function directoryCreationPath(path, resolveParent = process.platform === 'win32') {
    if (!resolveParent)
        return path;
    // Resolve existing parents, not the leaf: directory links can reject mkdir
    // even while ordinary reads and writes through the same link succeed.
    let parent = dirname(resolve(path));
    const missing = [basename(path)];
    let physicalParent;
    for (;;) {
        try {
            physicalParent = await realpath(parent);
            break;
        }
        catch (error) {
            const ancestor = dirname(parent);
            if (!isErrno(error, 'ENOENT') || ancestor === parent)
                throw error;
            missing.unshift(basename(parent));
            parent = ancestor;
        }
    }
    return join(physicalParent, ...missing);
}
async function createStateDirectory(path) {
    const physical = await directoryCreationPath(path);
    await mkdir(physical, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32')
        return;
    await assertDirectoryNonSymlink(physical);
    if (normalizeCanonicalSelfUpdateTargetPath(await realpath(path))
        !== normalizeCanonicalSelfUpdateTargetPath(await realpath(physical))) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'state_parent_changed');
    }
}
async function ensureSecureDirectory(path) {
    await createStateDirectory(path);
    await assertDirectoryNonSymlink(path);
    await chmod(path, 0o700);
}
async function ensureStateRootForLock(path) {
    try {
        await assertDirectoryNonSymlink(path);
        return;
    }
    catch (error) {
        if (!isErrno(error, 'ENOENT'))
            throw error;
    }
    await createStateDirectory(path);
    await assertDirectoryNonSymlink(path);
    await chmod(path, 0o700);
}
async function bindJournalToTarget(paths, journal) {
    if (journal.schema_version !== JOURNAL_SCHEMA_VERSION || !journal.target_path) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'journal_target_missing');
    }
    const expected = normalizeCanonicalSelfUpdateTargetPath(journal.target_path);
    if (journal.target_path !== expected) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'journal_target_not_canonical');
    }
    const expectedConfigured = journal.configured_target_path === undefined
        ? expected
        : normalizeCanonicalSelfUpdateTargetPath(journal.configured_target_path);
    if (journal.configured_target_path !== undefined && journal.configured_target_path !== expectedConfigured) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'journal_configured_target_not_normalized');
    }
    let actual;
    try {
        actual = await canonicalLogicalTargetPath(paths.targetPath);
    }
    catch (error) {
        // An explicit durable state directory can outlive the install parent. In
        // that case symlinks cannot be resolved, so only the caller's matching
        // logical absolute path can preserve the journal binding.
        if (!hasErrnoCause(error, 'ENOENT'))
            throw error;
        if (paths.configuredTargetPath !== expectedConfigured) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'journal_target_mismatch');
        }
        paths.targetPath = expected;
        return journal;
    }
    if (actual !== expected) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'journal_target_mismatch');
    }
    paths.targetPath = expected;
    return journal;
}
async function canonicalLogicalTargetPath(targetPath) {
    const absoluteTarget = resolve(targetPath);
    let canonicalParent;
    try {
        canonicalParent = await realpath(dirname(absoluteTarget));
    }
    catch (error) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'target_parent_unresolvable', { cause: error });
    }
    return normalizeCanonicalSelfUpdateTargetPath(join(canonicalParent, basename(absoluteTarget)));
}
export function normalizeCanonicalSelfUpdateTargetPath(targetPath, platform = process.platform) {
    if (platform !== 'win32')
        return resolve(targetPath);
    const withoutNamespace = targetPath
        .replace(/^\\\\\?\\UNC\\/i, '\\\\')
        .replace(/^\\\\\?\\/i, '');
    return win32.normalize(withoutNamespace).toLowerCase();
}
async function assertDirectoryNonSymlink(path) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_state_directory');
    }
    await realpath(path);
}
async function assertRegularNonSymlink(path, kind) {
    const info = await lstat(path, { bigint: true });
    if (info.isSymbolicLink() || !info.isFile()) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, `${kind}_not_regular`);
    }
    if (process.platform === 'win32' && info.dev === 0n) {
        const witnessed = captureSelfUpdateFileIdentity(path, `${kind}_changed_during_capture`);
        if (witnessed.ino !== info.ino || witnessed.birthtimeNs !== info.birthtimeNs) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, `${kind}_changed_during_capture`);
        }
        Object.assign(info, { dev: witnessed.dev });
    }
    return info;
}
async function moveRegularFile(source, destination, mode) {
    await assertRegularNonSymlink(source, 'staged');
    try {
        await rename(source, destination);
        await chmod(destination, mode);
    }
    catch (error) {
        if (!isErrno(error, 'EXDEV'))
            throw error;
        await copyRegularFile(source, destination, mode);
        await rm(source, { force: true });
    }
}
function captureSelfUpdateFileIdentity(path, detail) {
    try {
        return assetstore.captureRegularAssetFileIdentity(path);
    }
    catch (error) {
        if (isUnsafeAssetFileIdentity(error)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, detail, { cause: error });
        }
        throw error;
    }
}
function isUnsafeAssetFileIdentity(error) {
    return isErrno(error, 'UNSAFE_ASSET_STORE_PATH');
}
async function copyRegularFile(source, destination, mode, expected) {
    await writeExclusiveFile(destination, await readRegularFile(source, expected), mode);
}
async function readRegularFile(source, expected) {
    const before = expected ?? captureSelfUpdateFileIdentity(source, 'source_not_regular');
    const sourceHandle = await open(source, constants.O_RDONLY | noFollowFlag());
    try {
        assetstore.assertOpenedRegularAssetFile(sourceHandle.fd, source, before);
        const bytes = await sourceHandle.readFile();
        assetstore.assertOpenedRegularAssetFile(sourceHandle.fd, source, before);
        return bytes;
    }
    catch (error) {
        if (isUnsafeAssetFileIdentity(error)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'source_changed_during_read', { cause: error });
        }
        throw error;
    }
    finally {
        await sourceHandle.close().catch(() => { });
    }
}
async function readBoundedFile(handle, maxBytes) {
    const bytes = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < bytes.byteLength) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, null);
        if (bytesRead === 0)
            break;
        offset += bytesRead;
    }
    return bytes.subarray(0, offset);
}
function assertExclusivePublicationIdentity(fd, path, expected, detail) {
    try {
        assetstore.assertOpenedRegularAssetFile(fd, path, expected, 'write');
    }
    catch (error) {
        if (isUnsafeAssetFileIdentity(error)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, detail, { cause: error });
        }
        throw error;
    }
}
function sameNativeFileIdentity(actual, expected) {
    return actual.dev === expected.dev && actual.ino === expected.ino && actual.birthtimeNs === expected.birthtimeNs;
}
function sameExclusiveFileSnapshot(actual, expected) {
    return actual.isFile() && !actual.isSymbolicLink() && actual.nlink === 1n
        && sameNativeFileIdentity(actual, expected) && actual.size === expected.size
        && actual.mode === expected.mode && actual.uid === expected.uid && actual.gid === expected.gid
        && actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs;
}
async function discardExclusiveFile(path, directoryIdentity, snapshot) {
    if (!snapshot)
        return;
    try {
        await assertDirectoryIdentity(dirname(path), directoryIdentity);
        const current = assetstore.captureRegularAssetFileSnapshot(path, constants.O_WRONLY);
        if (!sameExclusiveFileSnapshot(current, snapshot))
            return;
        await rm(path, { force: true });
        await syncDirectoryDurably(dirname(path));
    }
    catch { /* Retain receipts whose ownership or file version can no longer be proven. */ }
}
async function writeExclusiveFile(destination, bytes, mode, publication) {
    const stagingPath = await directoryCreationPath(publication?.ownershipReceiptPath ?? destination);
    const stagingDirectory = dirname(stagingPath);
    const stagingDirectoryIdentity = await readDirectoryIdentity(stagingDirectory);
    if (publication
        && dirname(resolve(publication.ownershipReceiptPath)) !== dirname(resolve(destination))) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'bootstrap_controller_ownership_receipt_outside_directory');
    }
    let claimPublished = false;
    let completed = false;
    let cleanupSnapshot;
    const destinationHandle = await open(stagingPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag(), mode);
    try {
        // Capture the created inode from the held FD before the first fallible await.
        const created = fstatSync(destinationHandle.fd, { bigint: true });
        if (created.isFile() && created.size === 0n && created.nlink === 1n)
            cleanupSnapshot = created;
        const openedIdentity = { dev: created.dev, ino: created.ino, birthtimeNs: created.birthtimeNs };
        const opened = await destinationHandle.stat({ bigint: true });
        if (!opened.isFile() || !sameNativeFileIdentity(opened, openedIdentity)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'destination_not_regular');
        }
        assertExclusivePublicationIdentity(destinationHandle.fd, stagingPath, openedIdentity, 'destination_changed_during_write');
        // An interrupted write has unknown bytes; retain it unless a complete version is captured.
        cleanupSnapshot = undefined;
        await destinationHandle.writeFile(bytes);
        await destinationHandle.chmod(mode);
        cleanupSnapshot = fstatSync(destinationHandle.fd, { bigint: true });
        await destinationHandle.sync();
        await assertDirectoryIdentity(stagingDirectory, stagingDirectoryIdentity);
        if (publication) {
            await syncDirectoryDurably(dirname(destination));
            if (opened.dev <= 0n || opened.ino <= 0n) {
                throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'bootstrap_controller_ownership_receipt_mismatch');
            }
            assertExclusivePublicationIdentity(destinationHandle.fd, publication.ownershipReceiptPath, openedIdentity, 'bootstrap_controller_ownership_receipt_mismatch');
            await link(stagingPath, await directoryCreationPath(destination));
            await syncDirectoryDurably(dirname(destination));
            claimPublished = true;
            await assertDirectoryIdentity(stagingDirectory, stagingDirectoryIdentity);
            assertExclusivePublicationIdentity(destinationHandle.fd, destination, openedIdentity, 'bootstrap_controller_claim_receipt_mismatch');
            await publication.onClaimCreated();
        }
        else {
            assertExclusivePublicationIdentity(destinationHandle.fd, stagingPath, openedIdentity, 'destination_changed_during_write');
        }
        completed = true;
    }
    finally {
        await destinationHandle.close().catch(() => { });
        if (!completed && !claimPublished)
            await discardExclusiveFile(stagingPath, stagingDirectoryIdentity, cleanupSnapshot);
    }
}
async function restoreBackup(paths, journal, force = false) {
    await assertStateRootIdentity(paths);
    if (!journal.backup_name)
        return;
    const backupPath = join(paths.backups, journal.backup_name);
    try {
        await assertRegularNonSymlink(backupPath, 'backup');
    }
    catch (error) {
        if (!force && isErrno(error, 'ENOENT'))
            return;
        throw error;
    }
    const targetInfo = await lstat(paths.targetPath).catch((error) => {
        if (isErrno(error, 'ENOENT'))
            return undefined;
        throw error;
    });
    if (targetInfo?.isSymbolicLink()) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'target_became_symlink');
    }
    const restoreTmp = join(dirname(paths.targetPath), `.${journal.transaction_id}.evolver-rollback`);
    await rm(restoreTmp, { force: true });
    await copyRegularFile(backupPath, restoreTmp, Number(targetInfo?.mode ?? 0o755) & 0o777);
    await rename(restoreTmp, paths.targetPath);
}
async function cleanupTransactionFiles(paths, journal) {
    await assertStateRootIdentity(paths);
    if (journal.staged_name)
        await rm(join(paths.staging, journal.staged_name), { force: true }).catch(() => { });
    await assertStateRootIdentity(paths);
    if (journal.backup_name)
        await rm(join(paths.backups, journal.backup_name), { force: true }).catch(() => { });
    await assertStateRootIdentity(paths);
}
async function writeJournal(path, journal) {
    path = await directoryCreationPath(path);
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, `${JSON.stringify(journal)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
    await chmod(path, 0o600);
}
async function readJournal(path) {
    let journalHandle;
    let identity;
    try {
        identity = captureSelfUpdateFileIdentity(path, 'unsafe_journal');
        journalHandle = await open(path, constants.O_RDONLY | noFollowFlag());
    }
    catch (error) {
        if (isErrno(error, 'ENOENT') && !identity)
            return undefined;
        if (isErrno(error, 'ENOENT') || isErrno(error, 'ELOOP')) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_journal', { cause: error });
        }
        throw error;
    }
    try {
        assetstore.assertOpenedRegularAssetFile(journalHandle.fd, path, identity);
        const info = await journalHandle.stat({ bigint: true });
        if (info.size > BigInt(MAX_JOURNAL_BYTES)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_journal');
        }
        const bytes = await readBoundedFile(journalHandle, MAX_JOURNAL_BYTES);
        assetstore.assertOpenedRegularAssetFile(journalHandle.fd, path, identity);
        if (bytes.byteLength > MAX_JOURNAL_BYTES) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_journal');
        }
        const parsed = JSON.parse(bytes.toString('utf8'));
        if (!isJournal(parsed))
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.RECOVERY_REQUIRED, 'invalid_journal');
        return parsed;
    }
    catch (error) {
        if (isUnsafeAssetFileIdentity(error)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'unsafe_journal', { cause: error });
        }
        throw error;
    }
    finally {
        await journalHandle.close().catch(() => { });
    }
}
function isJournal(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const journal = value;
    const validBase = typeof journal.transaction_id === 'string'
        && isJournalStage(journal.stage)
        && typeof journal.from_version === 'string'
        && typeof journal.target_version === 'string'
        && typeof journal.installing_pid === 'number'
        && typeof journal.recovery_attempts === 'number'
        && (journal.staged_name === undefined || isSafeManagedName(journal.staged_name, '.staged'))
        && (journal.backup_name === undefined || isSafeManagedName(journal.backup_name, '.backup'))
        && (journal.verified_sha256 === undefined || /^[0-9a-f]{64}$/.test(journal.verified_sha256));
    if (!validBase)
        return false;
    if (journal.schema_version === 1) {
        return journal.target_path === undefined && journal.configured_target_path === undefined;
    }
    return journal.schema_version === JOURNAL_SCHEMA_VERSION
        && typeof journal.target_path === 'string'
        && journal.target_path.length > 0
        && journal.target_path.length <= 4_096
        && (process.platform === 'win32' ? win32.isAbsolute(journal.target_path) : isAbsolute(journal.target_path))
        && (journal.configured_target_path === undefined || (typeof journal.configured_target_path === 'string'
            && journal.configured_target_path.length > 0
            && journal.configured_target_path.length <= 4_096
            && (process.platform === 'win32'
                ? win32.isAbsolute(journal.configured_target_path)
                : isAbsolute(journal.configured_target_path))
            && journal.configured_target_path === normalizeCanonicalSelfUpdateTargetPath(journal.configured_target_path)));
}
function isSafeManagedName(value, suffix) {
    return typeof value === 'string'
        && value.length >= suffix.length + 1
        && value.length <= 160
        && value.endsWith(suffix)
        && /^[0-9A-Za-z.-]+$/.test(value)
        && !value.includes('..');
}
function isJournalStage(value) {
    return value === 'preparing' || value === 'downloaded' || value === 'verified' || value === 'backed_up' || value === 'installed'
        || value === 'install_pending' || value === 'restarted' || value === 'health_check_pending' || value === 'rolling_back'
        || value === 'rollback_pending'
        || value === 'confirmed' || value === 'rolled_back' || value === 'rollback_failed';
}
function isTerminal(stage) {
    return stage === 'confirmed' || stage === 'rolled_back';
}
async function acquireLock(path, pid, beforeStaleLockReclaim, expectedRootIdentity) {
    path = await directoryCreationPath(path);
    const rootDirectory = dirname(path);
    const rootIdentity = expectedRootIdentity ?? await readDirectoryIdentity(rootDirectory);
    await assertDirectoryIdentity(rootDirectory, rootIdentity);
    const owner = { pid, token: randomBytes(16).toString('hex') };
    const visited = new Set();
    let generationPath = path;
    while (true) {
        await assertDirectoryIdentity(rootDirectory, rootIdentity);
        const existing = await readLockGeneration(generationPath);
        if (!existing) {
            if (await publishLockGeneration(path, generationPath, owner, rootIdentity)) {
                await assertDirectoryIdentity(rootDirectory, rootIdentity);
                return { ...owner, rootPath: path, rootIdentity, generationPath };
            }
            continue;
        }
        if (visited.has(generationPath)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UPDATE_LOCKED, 'update_lock_invalid_chain');
        }
        visited.add(generationPath);
        const released = await lockGenerationReleased(path, existing.owner.token);
        if (!released && processAlive(existing.owner.pid)) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UPDATE_LOCKED, 'update_lock_held');
        }
        await beforeStaleLockReclaim?.();
        generationPath = successorLockGenerationPath(path, existing.owner.token);
    }
}
async function releaseLock(_path, lease) {
    const path = lease.rootPath;
    await assertDirectoryIdentity(dirname(path), lease.rootIdentity);
    const current = await readLockGeneration(lease.generationPath);
    await assertDirectoryIdentity(dirname(path), lease.rootIdentity);
    if (current?.owner.pid !== lease.pid || current.owner.token !== lease.token)
        return;
    try {
        await mkdir(lockReleaseMarkerPath(path, lease.token), { mode: 0o700 });
    }
    catch (error) {
        if (!isErrno(error, 'EEXIST'))
            throw error;
        await lockGenerationReleased(path, lease.token);
    }
    await assertDirectoryIdentity(dirname(path), lease.rootIdentity);
}
async function publishLockGeneration(rootPath, generationPath, owner, rootIdentity) {
    const rootDirectory = dirname(rootPath);
    const candidatePath = `${rootPath}.${owner.token}.candidate`;
    let candidateCreated = false;
    try {
        await assertDirectoryIdentity(rootDirectory, rootIdentity);
        await mkdir(candidatePath, { mode: 0o700 });
        candidateCreated = true;
        await assertDirectoryIdentity(rootDirectory, rootIdentity);
        await writeExclusiveFile(join(candidatePath, 'owner.json'), Buffer.from(`${JSON.stringify(owner)}\n`), 0o600);
        await assertDirectoryIdentity(rootDirectory, rootIdentity);
        try {
            // A fully populated, non-empty directory is published atomically. Unlike
            // renaming the stale shared lock itself, a losing rename cannot replace a
            // winner's non-empty generation directory on POSIX or Windows.
            await rename(candidatePath, generationPath);
            return true;
        }
        catch (error) {
            if (!isLockPublishContention(error))
                throw error;
            // Only a valid, fully published generation proves that this rename lost
            // the ownership race. Do not turn unrelated I/O or permission failures
            // into an unbounded contention retry.
            const published = await readLockGeneration(generationPath);
            if (!published)
                throw error;
            return false;
        }
    }
    finally {
        if (candidateCreated) {
            try {
                await assertDirectoryIdentity(rootDirectory, rootIdentity);
                await rm(candidatePath, { force: true, recursive: true });
            }
            catch { /* Retain candidates when their original state tree is unavailable. */ }
        }
    }
}
async function readLockGeneration(path) {
    let info;
    try {
        info = await lstat(path);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT'))
            return undefined;
        throw error;
    }
    if (info.isSymbolicLink()) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UPDATE_LOCKED, 'update_lock_unsafe');
    }
    const ownerPath = info.isDirectory()
        ? join(path, 'owner.json')
        : info.isFile()
            ? path
            : undefined;
    if (!ownerPath) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UPDATE_LOCKED, 'update_lock_unsafe');
    }
    const owner = await readLockOwner(ownerPath);
    if (!owner) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UPDATE_LOCKED, 'update_lock_invalid');
    }
    return { owner };
}
async function readLockOwner(path) {
    let handle;
    try {
        const before = await lstat(path);
        if (before.isSymbolicLink() || !before.isFile() || before.size > 4_096)
            return undefined;
        const identity = assetstore.captureRegularAssetFileIdentity(path);
        handle = await open(path, constants.O_RDONLY | noFollowFlag());
        assetstore.assertOpenedRegularAssetFile(handle.fd, path, identity);
        const opened = await handle.stat({ bigint: true });
        if (opened.size > 4096n)
            return undefined;
        const bytes = await readBoundedFile(handle, 4_096);
        assetstore.assertOpenedRegularAssetFile(handle.fd, path, identity);
        if (bytes.byteLength > 4_096)
            return undefined;
        const parsed = JSON.parse(bytes.toString('utf8'));
        if (!parsed || typeof parsed !== 'object')
            return undefined;
        const owner = parsed;
        return Number.isSafeInteger(owner.pid)
            && typeof owner.pid === 'number'
            && owner.pid > 0
            && typeof owner.token === 'string'
            && /^[0-9a-f]{32}$/.test(owner.token)
            ? { pid: owner.pid, token: owner.token }
            : undefined;
    }
    catch (error) {
        if (isUnsafeAssetFileIdentity(error)
            || isErrno(error, 'ENOENT') || isErrno(error, 'ELOOP') || error instanceof SyntaxError)
            return undefined;
        throw error;
    }
    finally {
        await handle?.close().catch(() => { });
    }
}
async function lockGenerationReleased(rootPath, token) {
    try {
        const info = await lstat(lockReleaseMarkerPath(rootPath, token));
        if (info.isSymbolicLink() || !info.isDirectory()) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UPDATE_LOCKED, 'update_lock_release_unsafe');
        }
        return true;
    }
    catch (error) {
        if (isErrno(error, 'ENOENT'))
            return false;
        throw error;
    }
}
function successorLockGenerationPath(rootPath, token) {
    return `${rootPath}.${token}.next`;
}
function lockReleaseMarkerPath(rootPath, token) {
    return `${rootPath}.${token}.released`;
}
function isLockPublishContention(error) {
    return isErrno(error, 'EEXIST')
        || isErrno(error, 'ENOTEMPTY')
        || isErrno(error, 'ENOTDIR')
        || isErrno(error, 'EISDIR')
        || (process.platform === 'win32' && isErrno(error, 'EPERM'));
}
function processAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return isErrno(error, 'EPERM');
    }
}
async function assertSameFileIdentity(path, expected) {
    await assertRegularNonSymlink(path, 'target');
    const current = captureSelfUpdateFileIdentity(path, 'target_changed_during_update');
    if (!sameNativeFileIdentity(current, expected)) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.UNSAFE_UPDATE_PATH, 'target_changed_during_update');
    }
}
export async function preflightManagedStagedBinary(targetPath, expectedVersion, probe = execStagedBinaryProbe) {
    await assertRegularNonSymlink(targetPath, 'staged');
    const probeOptions = {
        cwd: dirname(targetPath),
        timeout: STAGED_BINARY_PREFLIGHT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 16 * 1024,
        env: stagedBinaryPreflightEnvironment(),
    };
    let versionOutput;
    try {
        versionOutput = (await probe(targetPath, ['--version'], probeOptions)).stdout;
    }
    catch (error) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'staged_preflight_version_failed', { cause: error });
    }
    const actualVersion = versionOutput.trim().split(/\r?\n/, 1)[0] ?? '';
    let versionMatches = false;
    try {
        versionMatches = ops.normalizeConcreteVersion(actualVersion)
            === ops.normalizeConcreteVersion(expectedVersion);
    }
    catch {
        versionMatches = false;
    }
    if (!versionMatches) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'staged_preflight_version_mismatch');
    }
    try {
        await probe(targetPath, ['proxy', '--help'], probeOptions);
    }
    catch (error) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'staged_preflight_proxy_failed', { cause: error });
    }
}
async function execStagedBinaryProbe(targetPath, args, options) {
    const { stdout } = await execFileAsync(targetPath, [...args], options);
    return { stdout };
}
function stagedBinaryPreflightEnvironment() {
    const allowed = ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'];
    return Object.fromEntries(allowed.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}
async function readInstalledVersion(targetPath) {
    const { stdout } = await execFileAsync(targetPath, ['--version'], {
        cwd: dirname(targetPath),
        timeout: 15_000,
        windowsHide: true,
        maxBuffer: 16 * 1024,
        env: readBackEnvironment(),
    });
    return stdout.trim().split(/\r?\n/, 1)[0] ?? '';
}
function readBackEnvironment() {
    const allowed = ['PATH', 'Path', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME'];
    return Object.fromEntries(allowed.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}
function noFollowFlag() {
    return typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
}
function isErrno(error, code) {
    return typeof error === 'object' && error !== null && error.code === code;
}
function hasErrnoCause(error, code) {
    let current = error;
    for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        if (isErrno(current, code))
            return true;
        current = current.cause;
    }
    return false;
}
async function syncCommittedMigrationTargetIdentity(env, targetPath, targetVersion) {
    try {
        const explicit = env['EVOLVER_LIFECYCLE_STATE_DIR']?.trim();
        const home = env['EVOLVER_HOME'] ?? env['EVOMAP_HOME'] ?? join(homedir(), '.evomap');
        const stateDir = resolve(explicit || join(home, 'lifecycle'));
        const migrationPath = join(stateDir, 'migration.json');
        const info = await assertRegularNonSymlink(migrationPath, 'migration_state');
        if (Number(info.size) > 16 * 1024)
            return;
        const raw = (await readRegularFile(migrationPath)).toString('utf8');
        const record = JSON.parse(raw);
        if (!record || typeof record !== 'object' || record['state'] !== 'committed')
            return;
        if (typeof record['destPath'] !== 'string')
            return;
        const pathKey = (value) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
        if (pathKey(record['destPath']) !== pathKey(targetPath))
            return;
        const targetStat = await assertRegularNonSymlink(targetPath, 'target');
        if (targetStat.nlink !== 1n)
            return;
        const bytes = await readRegularFile(targetPath, { dev: targetStat.dev, ino: targetStat.ino, birthtimeNs: targetStat.birthtimeNs });
        const updated = {
            ...record,
            version: targetVersion,
            targetIdentity: {
                path: resolve(targetPath),
                device: targetStat.dev.toString(),
                inode: targetStat.ino.toString(),
                size: bytes.byteLength,
                linkCount: 1,
                mtimeNs: targetStat.mtimeNs.toString(),
                ctimeNs: targetStat.ctimeNs.toString(),
                sha256: createHash('sha256').update(bytes).digest('hex'),
            },
        };
        const tmpPath = join(stateDir, `.migration.json.${randomBytes(6).toString('hex')}.tmp`);
        try {
            await writeExclusiveFile(tmpPath, Buffer.from(`${JSON.stringify(updated)}\n`, 'utf8'), 0o600);
            await rename(tmpPath, migrationPath);
        }
        finally {
            await rm(tmpPath, { force: true }).catch(() => { });
        }
    }
    catch {
        // Missing or unmanaged migration state must never block self-update confirmation.
    }
}
function errorCode(error) {
    if (typeof error === 'object' && error !== null && typeof error.code === 'string') {
        return error.code;
    }
    return 'install_failed';
}