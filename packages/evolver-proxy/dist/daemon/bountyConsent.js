import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { hub } from '@evomap/evolver-core';
const TTL_MS = 5 * 60_000;
const MAX_PENDING = 128;
function lookupFingerprint(text, signals) {
    const normalized = text?.trim() || [...new Set(signals?.map((part) => part.trim().toLowerCase()).filter(Boolean))].sort();
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}
function remember(entries, record) {
    const first = entries.keys().next().value;
    if (entries.size >= MAX_PENDING && first !== undefined)
        entries.delete(first);
    const id = randomUUID();
    entries.set(id, record);
    return id;
}
export class BountyConsent {
    challenges = new Map();
    misses = new Map();
    recordMiss(sessionId, lookupScope, now, nodeId) {
        if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 128)
            return undefined;
        return remember(this.misses, { sessionId, lookup: lookupFingerprint(lookupScope.query, lookupScope.signals), expires: now + TTL_MS, nodeId });
    }
    prepare(scope, request, missId, now) {
        const binding = { scope: JSON.stringify([scope, request]), expires: now + TTL_MS };
        if (scope.mode !== 'miss')
            return remember(this.challenges, binding);
        if (typeof missId !== 'string')
            return undefined;
        const miss = this.misses.get(missId);
        if (!miss || miss.expires <= now || miss.sessionId !== scope.sessionId || miss.nodeId !== scope.nodeId
            || miss.lookup !== lookupFingerprint(request.query, request.signals))
            return undefined;
        return remember(this.challenges, { ...binding, expires: Math.min(binding.expires, miss.expires), missId });
    }
    consume(scope, request, challengeId, attestation, now, ipcToken) {
        if (typeof challengeId !== 'string' || typeof attestation !== 'string' || !/^[0-9a-f]{64}$/.test(attestation))
            return undefined;
        const challenge = this.challenges.get(challengeId);
        if (!challenge || challenge.expires <= now || challenge.scope !== JSON.stringify([scope, request]))
            return undefined;
        const expected = hub.attestBountyConfirmation(ipcToken, challengeId);
        if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(attestation, 'hex')))
            return undefined;
        const { missId } = challenge;
        const miss = missId === undefined ? undefined : this.misses.get(missId);
        if (missId !== undefined && (!miss || !this.misses.delete(missId)))
            return undefined;
        this.challenges.delete(challengeId);
        return () => {
            if (missId !== undefined && miss)
                this.misses.set(missId, miss);
        };
    }
}