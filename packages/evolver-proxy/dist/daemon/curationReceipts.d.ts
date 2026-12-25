import type { VerificationContextStore } from './observedEvidence.js';
export interface DeliveryState {
    status: string;
    dlq: boolean;
}
export type DeliveryStateOf = (envelopeId: string) => DeliveryState | undefined;
export declare function reconcilePublications(contexts: VerificationContextStore, stateOf: DeliveryStateOf, now: Date): void;