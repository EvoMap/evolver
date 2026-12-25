import { hub } from '@evomap/evolver-core';
export type AtpConsentSource = hub.AtpConsent['source'];
export interface AtpOrderConsentGate {
    assertAllowed(): void;
}
export declare class AtpProxySpendConsentError extends Error {
    readonly source: AtpConsentSource;
    constructor(source: AtpConsentSource);
}
export declare function getAtpProxyConsent(env?: NodeJS.ProcessEnv, ackPath?: string): {
    enabled: boolean;
    source: AtpConsentSource;
};
export declare function createAtpOrderConsentGate(env?: NodeJS.ProcessEnv, ackPath?: string): AtpOrderConsentGate;