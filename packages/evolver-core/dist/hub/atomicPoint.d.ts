import type { RecordLine } from './sessionGeneIr.js';
export declare const ATOMIC_POINT_VERSION = "atomic-point-v1";
export type PointScope = 'portable' | 'project_bound';
export type PointRejection = 'ir_invalid' | 'evidence_not_verbatim' | 'not_novel';
/** One non-obvious fact about a tool, as the plugin's distiller stated it, with the record lines that prove it. */
export interface AtomicPoint {
    scope: PointScope;
    bound_identifiers: string[];
    surface: string;
    trigger: string;
    insight: string;
    action: string[];
    applies_when: string;
    not_when: string;
    evidence: string[];
}
export type PointCheck = {
    ok: true;
    point: AtomicPoint;
    novelty_score?: number;
} | {
    ok: false;
    reason: PointRejection;
    field: string;
};
/** What survives of a quote once whitespace, the record's line-break mark, quoting and markdown emphasis are gone. */
export declare const comparableText: (value: string) => string;
/**
 * A quote of at least eight characters copied from the text of one record line. A record line writes its own line
 * breaks as ↵, so a quote may span those, but a quote that splices two record lines is not verbatim.
 */
export declare function isVerbatimEvidence(quote: string, record: readonly RecordLine[]): boolean;
/**
 * The point the plugin sent, normalized, or why it is refused. A project-bound point goes to project memory and is
 * never screened; a portable one must carry the three trigger-only baseline samples its distiller ran.
 */
export declare function checkAtomicPoint(raw: unknown, screen: unknown, record: readonly RecordLine[]): PointCheck;