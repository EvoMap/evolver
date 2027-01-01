import type { SandboxResourceBudget } from './sandboxRunner.js';
import type { RunOutput } from './validation.js';
import type { ValidationInvocation } from './validationSyntax.js';
interface Checkout {
    root: string;
    cwd: string;
    writable?: boolean;
    dependencies?: string;
}
export declare function windowsIsolationAvailable(): boolean;
export declare function runWindowsSandbox(invocation: ValidationInvocation, checkout: Checkout, budget: SandboxResourceBudget, timeout: number, signal?: AbortSignal): Promise<RunOutput>;
export {};