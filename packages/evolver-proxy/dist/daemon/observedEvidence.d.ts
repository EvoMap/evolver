import { assetstore, hub as hubNs, verify } from '@evomap/evolver-core';
import type { VerificationFailure } from './verificationFailure.js';
export interface VerificationContext {
    geneAssetId: string;
    geneId: string;
    root: string;
    head: string;
    diff?: string;
    commands: string[];
    checks: readonly verify.ObservedCheck[];
    planDigest?: string;
    distillInput: Record<string, unknown>;
    recordedAt: string;
    verifiedAt?: string;
    failedAtVerification?: number;
    lastAttempt?: {
        at: string;
        result: string;
        failure?: VerificationFailure;
        failedAttempts?: number;
    };
    /** The one verified Capsule this plan earned; a retry after a failed publish reuses it. */
    verifiedCapsuleAssetId?: string;
    published?: {
        at: string;
        envelopeId: string;
        assetIds: string[];
    };
    /** A publication taken back because its envelope was dead-lettered; it is restored if that envelope is replayed and delivered. */
    refusedPublication?: {
        at: string;
        envelopeId: string;
        assetIds: string[];
    };
    /** The stored Capsule a candidate is built from: the whole route without a plan, the fallback when a rerun cannot run. */
    draftCapsuleAssetId?: string;
}
export declare class VerificationContextStore {
    private readonly dir;
    constructor(assetStoreDir: string);
    private pathOf;
    get(geneAssetId: string): VerificationContext | undefined;
    /** A Gene is addressed by its content, so once it is published a later plan for it keeps that mark. */
    put(context: VerificationContext): void;
    /** The one write that drops a publication mark: its envelope was dead-lettered, so the Hub never took it. */
    retractPublication(geneAssetId: string, envelopeId: string, lastAttempt: NonNullable<VerificationContext['lastAttempt']>): boolean;
    private write;
    list(): VerificationContext[];
}
/** Old sidecars may already have lost cwd occurrences and must be observed again. */
export declare function hasVerificationPlan(context: VerificationContext): context is VerificationContext & {
    planDigest: string;
};
/** The project state a host hook recorded with an observed distillation, or none when it cannot be replayed. */
export declare function verificationContextOf(body: hubNs.ConversationDistillInput, gene: assetstore.AssetRecord, now: Date, checks: readonly verify.ObservedCheck[] | undefined): VerificationContext | undefined;
/**
 * Where background curation takes a stored draft. A check a host hook saw pass is still rerun when it can be, and the
 * draft rides along so a copy that cannot reproduce the session falls back to sending it as a candidate.
 */
export declare function curationContextOf(body: hubNs.ConversationDistillInput, gene: assetstore.AssetRecord, capsule: assetstore.AssetRecord, now: Date, checks: readonly verify.ObservedCheck[] | undefined): VerificationContext;
/** A success or an unverified pass carries the checks to rerun; a failed draft carries none, so it never gets a plan. */
export declare function isCuratableDraft(capsule: assetstore.AssetRecord): boolean;
/** A draft nothing here can rerun: background curation sends it to the Hub's trial as a candidate instead. */
export declare function draftCandidateContextOf(gene: assetstore.AssetRecord, capsule: assetstore.AssetRecord, now: Date): VerificationContext;
/** Whether a host hook observed the reused turn's last check and its result; agent-reported evidence never qualifies. */
export declare function isObservedCheckEvidence(evidence: Record<string, unknown> | undefined): boolean;
export type ObservedReuseRecording = 'recorded' | 'duplicate' | 'not_local' | 'no_task';
export declare function recordObservedReuse(store: assetstore.AssetStoreProvider, assetId: string, taskId: string | undefined, passed: boolean): Promise<ObservedReuseRecording>;