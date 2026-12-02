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
export declare function extractBinaryFromTarball(archive: Buffer, assetName: string, maxExtractedBytes: number): Promise<Buffer>;