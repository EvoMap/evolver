import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { digestOfSkillFiles } from './requiredSkills.js';
export const skillDigestPattern = /^[a-f0-9]{64}$/;
export const retirementSchema = z.strictObject({
    directories: z.array(z.string()),
    files: z.array(z.strictObject({ path: z.string(), digest: z.string().regex(skillDigestPattern) })),
});
function fileDigest(content) {
    return createHash('sha256').update(content).digest('hex');
}
export function captureRetirement(path, digest, readInstalled) {
    const directories = [];
    const files = readInstalled(path, directories);
    if (!files || digestOfSkillFiles(files) !== digest)
        return null;
    const implied = new Set();
    for (const file of files) {
        const components = file.path.split('/');
        while (components.length > 1) {
            components.pop();
            implied.add(components.join('/'));
        }
    }
    if (!directories.every((directory) => implied.has(directory)))
        return null;
    return { directories, files: files.map((file) => ({ path: file.path, digest: fileDigest(file.content) })) };
}
export function removeRetiredTree(path, witness, readInstalled) {
    const directories = [];
    const files = readInstalled(path, directories);
    const knownFiles = new Map(witness.files.map((file) => [file.path, file.digest]));
    const knownDirectories = new Set(witness.directories);
    if (!files || !files.every((file) => knownFiles.get(file.path) === fileDigest(file.content))
        || !directories.every((directory) => knownDirectories.has(directory)))
        return false;
    // A retry may see only a subset. Remove witnessed files and empty directories, never a new subtree.
    for (const file of files) {
        const target = join(path, file.path);
        if (!lstatSync(target).isFile() || knownFiles.get(file.path) !== fileDigest(readFileSync(target)))
            return false;
        unlinkSync(target);
    }
    for (const directory of directories.reverse())
        rmdirSync(join(path, directory));
    rmdirSync(path);
    return true;
}