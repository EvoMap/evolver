import type { SandboxResourceBudget } from './sandboxRunner.js';
import type { RunOutput } from './validation.js';
export declare function containerIdentity(): {
    name: string;
    sid: Buffer<ArrayBuffer>;
    system: string;
    dispose: () => void;
    directory(path: string, writable: boolean): void;
};
interface Invocation {
    sid: Buffer;
    app: string;
    args: string[];
    cwd: string;
    env: Record<string, string>;
    budget: SandboxResourceBudget;
}
export declare function launchContainer(input: Invocation): {
    poll: (wait: number) => RunOutput | undefined;
    dispose: () => void;
};
export {};