import { type ReadInstalled } from './branchSkillCleanup.js';
import type { InstalledSkill } from './install.js';
import type { BranchSkillRef, ResolvedSkill, Result } from './requiredSkills.js';
export declare function prepareBranchSkill(root: string, ref: BranchSkillRef, now: () => number, readInstalled: ReadInstalled): (skill: ResolvedSkill, materialize: (path: string, recordStage: (stage: string) => void) => Result<InstalledSkill>) => Result<InstalledSkill>;
/** A caller releases its own handle after finishing all reads. A lease has no time-based expiry. */
export declare function releaseBranchSkillLease(root: string, leaseId: string, readInstalled: ReadInstalled, now: () => number): {
    released: boolean;
    cleanupPending?: true;
};