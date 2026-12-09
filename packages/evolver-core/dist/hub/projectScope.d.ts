/** The marks that keep a Gene its distiller bound to one project in that project's memory, never in the shared network. */
export declare function portabilityMarks(scope: 'portable' | 'project_bound', boundIdentifiers: readonly string[]): string[];
/** A Gene its distiller declared usable only inside the project it came from. */
export declare function isProjectBoundGene(gene: Readonly<Record<string, unknown>>): boolean;
/** The explicit local-only mark belongs to the Gene, not arbitrary content carrying the same string. */
export declare function containsProjectBoundGene(assets: readonly Readonly<Record<string, unknown>>[]): boolean;