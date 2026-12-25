type Env = Readonly<Record<string, string | undefined>>;
export interface AtpConsent {
    enabled: boolean;
    source: 'env' | 'ack' | 'default';
    ackPath: string;
    needsReconfirmation?: true;
}
export declare function resolveAtpHome(env?: Env): string;
export declare function atpConsentPath(env?: Env): string;
export declare function splitAtpConsentHome(env: Env, ackPath: string): boolean;
export declare function atpConsentOverride(env: Env): boolean | null;
export declare function getAtpConsent(env?: Env, ackPath?: string): AtpConsent;
export {};