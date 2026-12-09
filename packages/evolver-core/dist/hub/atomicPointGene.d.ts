import type { AssetRecord, GeneBundleAdmissionV1 } from '../assetstore/provider.js';
import { type AtomicPointMeta } from '../wire/index.js';
import type { AtomicPoint, PointScope } from './atomicPoint.js';
import type { ConversationDistillResult, QualityGate } from './conversationDistiller.js';
import { type CompiledSessionGene } from './sessionGeneIr.js';
/** Who else already states this fact: the same scope, and enough of the same trigger, insight and steps. */
export interface PointProfile {
    scope: PointScope;
    facts: ReadonlySet<string>;
}
/** What an atomic point carries beyond its Gene fields: local-only evidence and what dedupe compares. */
export interface PointAdmission {
    meta: AtomicPointMeta;
    evidence: string[];
    profile: PointProfile;
}
/**
 * The point as Gene fields. The strategy leads with the fact, then the steps, then when it applies and when not, so
 * an injected point always explains itself and has the four lines local recall needs to inject it.
 */
export declare function compiledGeneOf(point: AtomicPoint): CompiledSessionGene;
export declare function profileOf(point: AtomicPoint): PointProfile;
/** A scoped logical ID binds the project to this point without exposing the project's fingerprint as a field. */
export declare function scopeAtomicPointId(id: string, project: string): string;
/**
 * A stored atomic point of the same scope that states the same fact, whatever tool name it was filed under; a new case
 * is merged into it rather than stored beside.
 */
export declare function matchesStoredPoint(gene: Readonly<AssetRecord>, profile: PointProfile, project: string | undefined): boolean;
/**
 * A point that states a stored point's fact again: its Capsule becomes one more case of that Gene, stored when the
 * request asked to persist, and no second Gene is minted.
 */
export declare function planStoredPointMerge(stored: AssetRecord, capsule: AssetRecord, gate: QualityGate, signals: string[], persist: boolean): ReturnType<GeneBundleAdmissionV1<ConversationDistillResult>['plan']>;