export declare const NODE_SECRET_RE: RegExp;
export declare function readSecretFromStdin(label: string): {
    ok: true;
    value: string;
} | {
    ok: false;
    error: string;
};
export declare function resolveDirectSecretFlags(flags: Record<string, string | true>, env: Record<string, string | undefined>, json: boolean): {
    ok: true;
    invite?: string;
    nodeSecret?: string;
} | {
    ok: false;
    error: string;
};
export interface DirectCredentialInput {
    hubUrl: string;
    invite?: string;
    nodeId?: string;
    nodeSecret?: string;
    allowInsecure: boolean;
    force: boolean;
}
export interface ResolvedCredentials {
    nodeId: string;
    nodeSecret: string;
    source: 'flag_secret' | 'invite_redeem' | 'reused' | 'open_enroll';
    enrollmentState?: string;
}
export interface PromptDeps {
    prompt?: (question: string) => Promise<string>;
}
export declare function canPromptUser(deps: PromptDeps): boolean;
export declare function askUserPrompt(deps: PromptDeps, question: string): Promise<string>;
export declare function askSecretPrompt(deps: PromptDeps, question: string): Promise<string>;
export declare function probePrivateHub(fetchFn: typeof globalThis.fetch, hubUrl: string, allowInsecure?: boolean): Promise<{
    ok: true;
} | {
    ok: false;
    error: string;
}>;
export declare function resolveDirectCredentials(params: {
    opts: DirectCredentialInput;
    deps: PromptDeps;
    fetchFn: typeof globalThis.fetch;
    existing: Record<string, string>;
}): Promise<{
    ok: true;
    creds: ResolvedCredentials;
} | {
    ok: false;
    error: string;
}>;