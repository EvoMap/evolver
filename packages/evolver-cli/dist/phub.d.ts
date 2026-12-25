import { type DoctorDeps } from './doctor.js';
import { type PhubDirectDeps } from './phubDirect.js';
export interface PhubDeps extends DoctorDeps, PhubDirectDeps {
    cwd?: string;
}
export declare function runPhubCommand(argv: readonly string[], deps?: PhubDeps): Promise<number>;