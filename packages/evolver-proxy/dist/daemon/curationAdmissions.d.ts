import { assetstore } from '@evomap/evolver-core';
import { type VerificationContextStore } from './observedEvidence.js';
export declare const PROXY_ADMISSION = "proxy-admission";
export declare function recordUncuratedAdmissions(store: assetstore.AssetStoreProvider, review: assetstore.ReviewLedger, contexts: VerificationContextStore, now: Date): Promise<void>;