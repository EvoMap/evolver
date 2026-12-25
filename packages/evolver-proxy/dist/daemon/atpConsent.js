import { hub } from '@evomap/evolver-core';
export class AtpProxySpendConsentError extends Error {
    source;
    constructor(source) {
        super(`autonomous ATP order refused: auto-spend consent is disabled (source: ${source})`);
        this.source = source;
        this.name = 'AtpProxySpendConsentError';
    }
}
export function getAtpProxyConsent(env = process.env, ackPath) {
    const { enabled, source } = hub.getAtpConsent(env, ackPath);
    return { enabled, source };
}
export function createAtpOrderConsentGate(env = process.env, ackPath) {
    return {
        assertAllowed() {
            const consent = getAtpProxyConsent(env, ackPath);
            if (!consent.enabled)
                throw new AtpProxySpendConsentError(consent.source);
        },
    };
}