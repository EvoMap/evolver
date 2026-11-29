import { z } from 'zod';
import { type SkillFile } from './requiredSkills.js';
export declare const skillDigestPattern: RegExp;
export declare const retirementSchema: z.ZodObject<{
    directories: z.ZodArray<z.ZodString>;
    files: z.ZodArray<z.ZodObject<{
        path: z.ZodString;
        digest: z.ZodString;
    }, z.core.$strict>>;
}, z.core.$strict>;
type Retirement = z.infer<typeof retirementSchema>;
export type ReadInstalled = (dir: string, directories?: string[]) => SkillFile[] | null;
export declare function captureRetirement(path: string, digest: string, readInstalled: ReadInstalled): Retirement | null;
export declare function removeRetiredTree(path: string, witness: Retirement, readInstalled: ReadInstalled): boolean;
export {};