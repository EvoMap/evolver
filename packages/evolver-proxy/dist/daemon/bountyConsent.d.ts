import { hub } from '@evomap/evolver-core';
type Scope = {
    sessionId: string;
    nodeId: string | undefined;
    mode: hub.BountyPreview['mode'];
    hubMode: hub.BountyPreview['hubMode'];
};
export declare class BountyConsent {
    private readonly challenges;
    private readonly misses;
    recordMiss(sessionId: unknown, lookupScope: Pick<hub.SanitizedBountyFromMissRequest, 'query' | 'signals'>, now: number, nodeId?: string): string | undefined;
    prepare(scope: Scope, request: hub.SanitizedBountyFromMissRequest, missId: unknown, now: number): string | undefined;
    consume(scope: Scope, request: hub.SanitizedBountyFromMissRequest, challengeId: unknown, attestation: unknown, now: number, ipcToken: string): (() => void) | undefined;
}
export {};