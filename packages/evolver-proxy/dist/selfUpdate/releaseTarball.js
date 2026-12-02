import { basename } from 'node:path';
import { createGunzip } from 'node:zlib';
import { SELF_UPDATE_FAILURE_CODES, selfUpdateFailure } from './failureCodes.js';
/**
 * Extract the binary `assetName` (matched by basename) out of a gzipped tar.
 * Inline parser — V2 has no `tar` dep and inheriting V1 #282's approach keeps
 * the install surface single-binary, no native deps. The parser is intentionally
 * minimal: it reads ustar/POSIX headers, joins prefix+name, and only accepts
 * regular file entries (type '0' / '\0'). Anything weird (symlinks, hard links,
 * device nodes, longlink GNU extensions for the binary name we care about) is
 * skipped — a release that hides the binary behind a symlink is treated the
 * same as one that omitted it, i.e. fallback_missing_binary, fail-closed.
 *
 * Path safety (basename-match is the safety mechanism, not a bug):
 *   We match entries by `basename(name)`, NOT by the full archived path. That
 *   means `./evolver-linux-x64`, `nested/dir/evolver-linux-x64`, AND a hostile
 *   `../../../etc/evolver-linux-x64` all resolve to the same matched entry —
 *   this is intentional. Legitimate goreleaser/release-it tarballs vary in how
 *   they nest the binary, so allowing any path with the right basename keeps
 *   the fallback robust. The hostile `../` case is harmless HERE because we
 *   NEVER use the archive-supplied `name` as a write target: we return the
 *   bytes in memory and `stageStagedBinary` writes them to its OWN tmpdir
 *   under `assetName` (a constant from `releaseAssetName()`), not under any
 *   archive-controlled path. Then the executor's verifyManifest gate hashes
 *   those bytes against the signed manifest before atomicReplace runs.
 *
 *   The V1 "unsafe tar entry" class of bugs comes from extracting EVERY entry
 *   to disk using its declared path. We don't extract to disk and we only ever
 *   touch the one entry whose basename matches — so there is no extraction
 *   tempdir to traverse out of.
 */
export async function extractBinaryFromTarball(archive, assetName, maxExtractedBytes) {
    const raw = await gunzipWithExtractedLimit(archive, maxExtractedBytes);
    const targetName = basename(assetName);
    let offset = 0;
    while (offset + 512 <= raw.length) {
        const header = raw.subarray(offset, offset + 512);
        offset += 512;
        if (isZeroTarBlock(header))
            break;
        let name = readTarString(header, 0, 100);
        const prefix = readTarString(header, 345, 155);
        if (prefix)
            name = `${prefix}/${name}`;
        const size = readTarOctal(header, 124, 12);
        const typeFlag = readTarString(header, 156, 1) || '0';
        if (offset + size > raw.length) {
            throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.FALLBACK_EXTRACT_FAILED, `truncated_tar_entry:${name}`);
        }
        const isRegularFile = typeFlag === '0' || typeFlag === '\0';
        if (isRegularFile && basename(name) === targetName) {
            return Buffer.from(raw.subarray(offset, offset + size));
        }
        // Advance past the entry body, rounded up to a 512-byte boundary.
        offset += Math.ceil(size / 512) * 512;
    }
    throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.FALLBACK_MISSING_BINARY, `fallback_missing_binary:${targetName}`);
}
function gunzipWithExtractedLimit(archive, maxExtractedBytes) {
    return new Promise((resolve, reject) => {
        const gunzip = createGunzip();
        const chunks = [];
        let totalBytes = 0;
        let settled = false;
        const fail = (err) => {
            if (settled)
                return;
            settled = true;
            gunzip.destroy();
            reject(err);
        };
        gunzip.on('data', (chunk) => {
            if (settled)
                return;
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += bytes.byteLength;
            if (totalBytes > maxExtractedBytes) {
                fail(selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.FALLBACK_EXTRACT_FAILED, `tarball_extracted_too_large:${totalBytes} > ${maxExtractedBytes}`));
                return;
            }
            chunks.push(bytes);
        });
        gunzip.once('error', (err) => {
            fail(selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.FALLBACK_EXTRACT_FAILED, `gunzip:${errorDetail(err)}`, { cause: err }));
        });
        gunzip.once('end', () => {
            if (settled)
                return;
            settled = true;
            resolve(Buffer.concat(chunks, totalBytes));
        });
        try {
            gunzip.end(archive);
        }
        catch (err) {
            fail(selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.FALLBACK_EXTRACT_FAILED, `gunzip:${errorDetail(err)}`, { cause: err }));
        }
    });
}
function readTarString(block, start, length) {
    let end = start;
    const max = start + length;
    while (end < max && block[end] !== 0)
        end++;
    return block.toString('utf8', start, end);
}
function readTarOctal(block, start, length) {
    const trimmed = readTarString(block, start, length).trim();
    if (!trimmed)
        return 0;
    const parsed = parseInt(trimmed, 8);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw selfUpdateFailure(SELF_UPDATE_FAILURE_CODES.FALLBACK_EXTRACT_FAILED, `invalid_tar_numeric_field:${trimmed}`);
    }
    return parsed;
}
function isZeroTarBlock(block) {
    for (let i = 0; i < block.length; i++) {
        if (block[i] !== 0)
            return false;
    }
    return true;
}
function errorDetail(err) {
    return err instanceof Error ? err.message : String(err);
}