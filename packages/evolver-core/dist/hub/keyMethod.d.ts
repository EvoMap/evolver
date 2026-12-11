import type { PointProfile } from './atomicPointGene.js';
import type { CompiledSessionGene, RecordLine } from './sessionGeneIr.js';
export declare const KEY_METHOD_VERSION = "key-method-v1";
export type MethodRejection = 'ir_invalid' | 'evidence_not_verbatim';
/** A general method another agent applies to the same kind of problem anywhere. */
export interface MethodGene {
    title: string;
    signals: string[];
    summary: string;
    strategy: string[];
    validation: string;
    avoid: string[];
}
export interface MethodCommand {
    cmd: string;
    ref: string;
}
/** The case the method was learned from, kept with this project only. */
export interface MethodCapsule {
    case: string;
    commands: MethodCommand[];
    check: MethodCommand | null;
    refs: string[];
}
export interface KeyMethod {
    gene: MethodGene;
    capsule: MethodCapsule;
}
export type MethodCheck = {
    ok: true;
    method: KeyMethod;
} | {
    ok: false;
    reason: MethodRejection;
    field: string;
};
/**
 * The method the plugin sent, normalized, or why it is refused: its Capsule may only cite commands the record ran,
 * and its strategy must fit what recall injects, or the Gene would be stored but never injected.
 */
export declare function checkKeyMethod(raw: unknown, record: readonly RecordLine[]): MethodCheck;
/** Everything another agent reads from the Gene, all of which must hold outside this project. */
export declare const methodSurface: (gene: MethodGene) => string[];
/**
 * The method as Gene fields. The steps come first, then the moves to avoid and how to confirm it worked, so an
 * injected method always has the four lines local recall needs. This case stays in project notes, which never leave
 * this machine.
 */
export declare function compiledMethodGeneOf({ gene, capsule }: KeyMethod): CompiledSessionGene;
/** The steps of a stored method Gene, without the moves to avoid and the closing check its compilation appended. */
export declare const storedMethodSteps: (strategy: readonly string[]) => string[];
/** Read through `storedMethodSteps` too, so a step written as `Avoid: …` counts the same here as in the stored Gene. */
export declare const methodProfileOf: (gene: MethodGene) => PointProfile;