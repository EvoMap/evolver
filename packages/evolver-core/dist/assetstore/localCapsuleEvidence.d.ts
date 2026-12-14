import { type AssetFileIdentity } from './assetStoreStorage.js';
import type { LocalCapsuleEvidenceV1 } from './provider.js';
export declare const MAX_LOCAL_EVIDENCE_QUOTES = 3;
export declare const MAX_LOCAL_EVIDENCE_QUOTE_CHARS = 2048;
export declare function validateLocalCapsuleEvidence(value: unknown): LocalCapsuleEvidenceV1;
export interface LocalCapsuleEvidenceSnapshot {
    rows: Map<string, LocalCapsuleEvidenceV1>;
    expectedDirectory: AssetFileIdentity;
    expectedFingerprint: string;
}
/** The store lock protects this read and any subsequent update. */
export declare function readLocalCapsuleEvidence(baseDir: string): LocalCapsuleEvidenceSnapshot;
export declare function prepareLocalCapsuleEvidence(rows: readonly LocalCapsuleEvidenceV1[]): string;
export declare function writeLocalCapsuleEvidence(baseDir: string, body: string, snapshot: LocalCapsuleEvidenceSnapshot): void;