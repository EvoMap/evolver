import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { ops } from '@evomap/evolver-core';
import { SELF_UPDATE_FAILURE_CODES, SelfUpdateFailureError, selfUpdateFailure } from './failureCodes.js';
import { releaseFetchFor } from './releaseFetch.js';
import { extractBinaryFromTarball } from './releaseTarball.js';
import { fetchReleaseBytes, fetchReleaseText } from './releaseTransfer.js';
const DEFAULT_RELEASES_URL = 'https://github.com/EvoMap/evolver/releases';
const SIGNED_MANIFEST_ASSET = 'evolver-update-manifest.json';
/**
 * Hard ceiling for primary release binaries. The binary is buffered before its
 * manifest hash is verified, so an unbounded response could exhaust memory
 * before the verification gate runs. 128MiB leaves headroom above current
 * single-platform binaries while bounding that pre-verification allocation.
 */
export const MAX_PRIMARY_BINARY_BYTES = 128 * 1024 * 1024;
/** Release metadata is untrusted and buffered before parsing or verification. */
export const MAX_RELEASE_METADATA_BYTES = 256 * 1024;
/** The compressed tarball is buffered before extraction, so its size is capped. */
export const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
/**
 * Hard ceiling for the decompressed tar stream. This is intentionally larger
 * than the compressed-body cap so normal binary tarballs still fit, while gzip
 * bombs fail before the extractor accumulates unbounded output in memory.
 */
export const MAX_EXTRACTED_TARBALL_BYTES = 128 * 1024 * 1024;
const SELF_UPDATE_RELEASE_BINARY_RE = /^evolver(?:\.exe|-(?:darwin-(?:arm64|x64)|linux-(?:arm64|x64)|windows-x64\.exe))?$/;
export function isStandaloneReleaseBinaryName(name) {
    return SELF_UPDATE_RELEASE_BINARY_RE.test(name.toLowerCase());
}
export function requiredVersionForRelease(raw) {
    try {
        return ops.requireSelfUpdateVersion(raw, 'required_version');
    }
    catch (err) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.BAD_REQUIRED_VERSION, errorDetail(err), { cause: err });
    }
}
export function releaseAssetName(platform = process.platform, arch = process.arch) {
    if (platform === 'darwin' && arch === 'arm64')
        return 'evolver-darwin-arm64';
    if (platform === 'darwin' && arch === 'x64')
        return 'evolver-darwin-x64';
    if (platform === 'linux' && arch === 'arm64')
        return 'evolver-linux-arm64';
    if (platform === 'linux' && arch === 'x64')
        return 'evolver-linux-x64';
    if (platform === 'win32' && arch === 'x64')
        return 'evolver-windows-x64.exe';
    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_FAILED, `unsupported_release_platform:${platform}:${arch}`);
}
export async function resolveGithubReleaseManifest(directive, opts = {}) {
    assertGithubUpdateChannelAvailable(directive);
    const version = requiredVersionForRelease(directive.required_version);
    const assetName = releaseAssetName(opts.platform, opts.arch);
    if (opts.requireSignedManifest) {
        return fetchSignedReleaseManifest(directive.release_url, version, assetName, releaseFetchOf(opts));
    }
    const sumsUrl = releaseDownloadUrl(directive.release_url, version, 'SHA256SUMS.txt');
    const text = await fetchReleaseText(sumsUrl, releaseFetchOf(opts), MAX_RELEASE_METADATA_BYTES);
    const sha256 = shaForAsset(text, assetName);
    return { version, artifacts: [{ path: assetName, sha256 }] };
}
const NPM_BINARY_REGISTRIES = Object.freeze([
    Object.freeze({ label: 'npmjs', baseUrl: 'https://registry.npmjs.org' }),
    Object.freeze({ label: 'npmmirror', baseUrl: 'https://registry.npmmirror.com' }),
]);
export async function downloadReleaseArtifact(targetVersion, directive, opts = {}) {
    const version = requiredVersionForRelease(targetVersion);
    const assetName = releaseAssetName(opts.platform, opts.arch);
    const sources = releaseSources(version, assetName, directive, opts);
    if (sources.length === 0) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.ALL_CHANNELS_EXHAUSTED, 'no_supported_update_channel');
    }
    const failures = [];
    let lastError;
    for (const source of sources) {
        try {
            return await source.download();
        }
        catch (err) {
            failures.push(`${source.label}=${failureDetail(err)}`);
            lastError = err;
        }
    }
    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.FALLBACK_DOWNLOAD_FAILED, `${assetName}:${failures.join('|')}`, { cause: lastError });
}
function releaseSources(version, assetName, directive, opts) {
    const npm = updateChannelAllowed(directive, 'npm')
        ? NPM_BINARY_REGISTRIES.map((registry) => ({
            label: registry.label,
            download: () => downloadNpmBinaryPackage(npmBinaryPackageUrl(registry.baseUrl, version, assetName), assetName, opts),
        }))
        : [];
    const github = updateChannelAllowed(directive, 'github')
        ? [
            { label: 'tarball', download: () => downloadReleaseTarball(version, assetName, directive, opts) },
            { label: 'binary', download: () => downloadBinaryAsset(version, assetName, directive, opts) },
        ]
        : [];
    return [...npm, ...github];
}
export function npmBinaryPackageUrl(registryBaseUrl, version, assetName) {
    const packageName = `evolver-bin-${assetName.replace(/^evolver-/, '').replace(/\.exe$/, '')}`;
    return `${registryBaseUrl}/@evomap/${packageName}/-/${packageName}-${version}.tgz`;
}
async function downloadNpmBinaryPackage(packageUrl, assetName, opts) {
    const packageBytes = Buffer.from(await fetchReleaseBytes(packageUrl, releaseFetchOf(opts), MAX_TARBALL_BYTES));
    const limit = resolvedExtractedTarballLimit(opts.maxExtractedTarballBytes);
    const releaseTarball = await extractBinaryFromTarball(packageBytes, `${assetName}.tar.gz`, limit);
    const binaryBytes = await extractBinaryFromTarball(releaseTarball, assetName, limit);
    return stageStagedBinary(binaryBytes, assetName, opts, 'npm');
}
async function downloadReleaseTarball(version, assetName, directive, opts) {
    const tarballName = `${assetName}.tar.gz`;
    const tarballUrl = releaseDownloadUrl(directive.release_url, version, tarballName);
    const tarballBytes = Buffer.from(await fetchReleaseBytes(tarballUrl, releaseFetchOf(opts), MAX_TARBALL_BYTES));
    if (tarballBytes.byteLength === 0) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, `empty_release_tarball:${tarballName}`);
    }
    const binaryBytes = await extractBinaryFromTarball(tarballBytes, assetName, resolvedExtractedTarballLimit(opts.maxExtractedTarballBytes));
    return stageStagedBinary(binaryBytes, assetName, opts, 'tarball');
}
async function downloadBinaryAsset(version, assetName, directive, opts) {
    const assetUrl = releaseDownloadUrl(directive.release_url, version, assetName);
    const bytes = Buffer.from(await fetchReleaseBytes(assetUrl, releaseFetchOf(opts), resolvedPrimaryBinaryLimit(opts.maxPrimaryBinaryBytes)));
    if (bytes.byteLength === 0) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, `empty release asset:${assetName}`);
    }
    return stageStagedBinary(bytes, assetName, opts, 'binary');
}
async function stageStagedBinary(bytes, assetName, opts, appliedVia) {
    const root = join(opts.tmpDir ?? tmpdir(), `evolver-update-${process.pid}-${randomBytes(6).toString('hex')}`);
    await mkdir(root, { recursive: true });
    const stagedPath = join(root, assetName);
    await writeFile(stagedPath, bytes, { mode: 0o755 });
    await chmod(stagedPath, 0o755);
    return {
        stagedPath,
        artifacts: [{ path: assetName, sha256: createHash('sha256').update(bytes).digest('hex') }],
        appliedVia,
    };
}
function failureDetail(err) {
    if (err instanceof SelfUpdateFailureError && err.failureCode)
        return `${err.failureCode}:${err.message}`;
    return errorDetail(err);
}
export async function atomicReplaceExecutable(stagedPath, opts = {}) {
    // The staged download must always be cleaned up, even when target resolution
    // or the install guard rejects BEFORE the copy: a verified release that then
    // fails the guard must not leave its temp staging file on disk. So the whole
    // body runs inside this try/finally, not just the copy/rename step.
    try {
        const target = resolveSelfUpdateTarget(opts);
        const targetPath = target.path;
        assertSafeExecutableTarget(targetPath, target.explicit);
        let st;
        try {
            st = await stat(stagedPath);
        }
        catch (err) {
            // The staged file existed right after download; a missing/unreadable file
            // here is a replace-phase precondition failure, so the failureCode must
            // line up with the executor's `replace_failed` coarse outcome rather than
            // misreport a download problem.
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REPLACE_FAILED, errorDetail(err), { cause: err });
        }
        if (!st.isFile()) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REPLACE_FAILED, 'staged_release_not_file');
        }
        const tmpPath = join(dirname(targetPath), `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.evolver-tmp`);
        try {
            await copyFile(stagedPath, tmpPath);
            await chmod(tmpPath, 0o755);
            if (process.platform === 'win32')
                await rm(targetPath, { force: true });
            await rename(tmpPath, targetPath);
        }
        catch (err) {
            await rm(tmpPath, { force: true }).catch(() => { });
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.COPY_FAILED, errorDetail(err), { cause: err });
        }
    }
    finally {
        await rm(stagedPath, { force: true }).catch(() => { });
    }
}
export function resolveSelfUpdateTarget(opts = {}) {
    const explicitTarget = opts.targetPath ?? opts.env?.['EVOLVER_SELF_UPDATE_TARGET_PATH']?.trim();
    if (explicitTarget)
        return { path: explicitTarget, explicit: true };
    const execPath = opts.processExecPath ?? process.execPath;
    // Split on both separators so a win32-shaped path (backslashes) is classified
    // correctly even when this check runs on a POSIX host (shape probes, tests).
    const segments = execPath.split(/[/\\]+/).filter(Boolean);
    const name = (segments.length > 0 ? segments[segments.length - 1] : basename(execPath)).toLowerCase();
    if (isStandaloneReleaseBinaryName(name))
        return { path: execPath, explicit: false };
    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.INSTALL_GUARD_UNREADABLE, `self_update_target_required:${execPath}`);
}
export function assertSelfUpdateProcessTargetBound(options, allowUnresolvedTarget = false) {
    let targetPath;
    try {
        targetPath = resolveSelfUpdateTarget(options).path;
    }
    catch {
        if (allowUnresolvedTarget)
            return;
        throw new Error('self_update_process_target_mismatch');
    }
    const processExecPath = options.processExecPath ?? process.execPath;
    try {
        if (canonicalExecutablePath(processExecPath) !== canonicalExecutablePath(targetPath)) {
            throw new Error('self_update_process_target_mismatch');
        }
    }
    catch {
        throw new Error('self_update_process_target_mismatch');
    }
}
export function selfUpdateProcessTargetBindable(options) {
    try {
        assertSelfUpdateProcessTargetBound(options);
        return true;
    }
    catch {
        return false;
    }
}
function canonicalExecutablePath(path) {
    const canonical = realpathSync.native(path);
    if (process.platform !== 'win32')
        return resolve(canonical);
    const withoutNamespace = canonical
        .replace(/^\\\\\?\\UNC\\/i, '\\\\')
        .replace(/^\\\\\?\\/i, '');
    return win32.normalize(withoutNamespace).toLowerCase();
}
function releaseDownloadUrl(releaseUrl, version, assetName) {
    let base;
    try {
        base = new URL(releaseUrl && releaseUrl.trim() ? releaseUrl : DEFAULT_RELEASES_URL);
    }
    catch (err) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_FAILED, 'invalid_release_url', { cause: err });
    }
    if (base.username || base.password) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_FAILED, 'invalid_release_url_credentials');
    }
    if (base.protocol !== 'https:' || base.hostname !== 'github.com') {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_FAILED, 'invalid_release_url_origin');
    }
    const parts = base.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'EvoMap' || parts[1] !== 'evolver' || parts[2] !== 'releases') {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_FAILED, 'invalid_release_url_repo');
    }
    return `https://github.com/EvoMap/evolver/releases/download/v${version}/${assetName}`;
}
async function fetchSignedReleaseManifest(releaseUrl, version, assetName, fetchFn) {
    const manifestUrl = releaseDownloadUrl(releaseUrl, version, SIGNED_MANIFEST_ASSET);
    const raw = await fetchReleaseText(manifestUrl, fetchFn, MAX_RELEASE_METADATA_BYTES);
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (err) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, `signed_manifest_invalid_json:${errorDetail(err)}`, { cause: err });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, 'signed_manifest_invalid');
    }
    const manifest = parsed;
    if (typeof manifest.signature !== 'string' || manifest.signature.length === 0) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'signed_manifest_missing_signature');
    }
    if (manifest.signatureAlg !== 'ed25519') {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.REJECTED_VERIFICATION, 'signed_manifest_unsupported_signature_alg');
    }
    const manifestVersion = ops.normalizeConcreteVersion(manifest.version);
    if (!manifestVersion) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, 'signed_manifest_invalid_version');
    }
    if (manifestVersion !== version) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOADED_VERSION_MISMATCH, 'signed_manifest_version_mismatch');
    }
    const artifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts : [];
    if (!artifacts.some((artifact) => artifact && typeof artifact.path === 'string' && basename(artifact.path) === assetName)) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, `signed_manifest_asset_missing:${assetName}`);
    }
    return manifest;
}
function releaseFetchOf(opts) {
    return opts.fetchFn ?? releaseFetchFor(opts.env ?? process.env);
}
function updateChannelAllowed(directive, channel) {
    return !directive.update_channels || directive.update_channels.includes(channel);
}
function assertGithubUpdateChannelAvailable(directive) {
    if (!updateChannelAllowed(directive, 'github')) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.ALL_CHANNELS_EXHAUSTED, 'github_update_channel_unavailable');
    }
}
function shaForAsset(sums, assetName) {
    for (const line of sums.split(/\r?\n/)) {
        const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
        if (match && basename(match[2] ?? '') === assetName)
            return (match[1] ?? '').toLowerCase();
    }
    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.DOWNLOAD_INCOMPLETE, `release_sha_missing:${assetName}`);
}
function assertSafeExecutableTarget(targetPath, explicitTarget) {
    const name = basename(targetPath).toLowerCase();
    if (!isStandaloneReleaseBinaryName(name) && !explicitTarget) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.INSTALL_GUARD_NAME_MISMATCH, `unsafe_self_update_target:${targetPath}`);
    }
}
function errorDetail(err) {
    if (err instanceof Error)
        return err.message;
    return String(err);
}
function resolvedExtractedTarballLimit(requested) {
    if (requested === undefined)
        return MAX_EXTRACTED_TARBALL_BYTES;
    if (!Number.isFinite(requested) || requested <= 0)
        return MAX_EXTRACTED_TARBALL_BYTES;
    return Math.min(Math.floor(requested), MAX_EXTRACTED_TARBALL_BYTES);
}
function resolvedPrimaryBinaryLimit(requested) {
    if (requested === undefined)
        return MAX_PRIMARY_BINARY_BYTES;
    if (!Number.isFinite(requested) || requested <= 0)
        return MAX_PRIMARY_BINARY_BYTES;
    // Tests may lower the cap without providing a production escape hatch that
    // could raise or disable the hard safety boundary.
    return Math.min(Math.floor(requested), MAX_PRIMARY_BINARY_BYTES);
}