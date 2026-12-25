import { type PhubProxyRestartOutcome } from './phubProxyRestart.js';
import { askUserPrompt, canPromptUser, NODE_SECRET_RE, type PromptDeps } from './phubCredentials.js';
import { type PhubFsDeps } from './phubStorage.js';
export { askUserPrompt, canPromptUser, NODE_SECRET_RE };
export interface DirectInitOptions {
    hubUrl: string;
    invite?: string;
    nodeId?: string;
    nodeSecret?: string;
    allowInsecure: boolean;
    noRestart: boolean;
    force: boolean;
    json: boolean;
}
export interface PhubDirectDeps extends PromptDeps, PhubFsDeps {
    env?: Record<string, string | undefined>;
    homeDir?: string;
    fetch?: typeof globalThis.fetch;
    restartProxy?: (opts: {
        env: NodeJS.ProcessEnv;
        expectedHubUrl?: string;
        expectExitPhub?: boolean;
    }) => Promise<PhubProxyRestartOutcome>;
    sleep?: (ms: number) => Promise<void>;
}
export declare function runDirectPhubInit(opts: DirectInitOptions, deps: PhubDirectDeps): Promise<number>;
export declare function runDirectPhubExit(opts: {
    purge: boolean;
    noRestart: boolean;
    json: boolean;
}, deps: PhubDirectDeps): Promise<number>;