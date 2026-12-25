const PROJECT_BOUND_MARK = 'portability:project_bound';
/** The marks that keep a Gene its distiller bound to one project in that project's memory, never in the shared network. */
export function portabilityMarks(scope, boundIdentifiers) {
    return [`portability:${scope}`, ...boundIdentifiers.map((name) => `bound:${name}`)];
}
/** A Gene its distiller declared usable only inside the project it came from. */
export function isProjectBoundGene(gene) {
    const marks = gene['epigenetic_marks'];
    return Array.isArray(marks) && marks.includes(PROJECT_BOUND_MARK);
}
/** The explicit local-only mark belongs to the Gene, not arbitrary content carrying the same string. */
export function containsProjectBoundGene(assets) {
    return assets.some((asset) => asset['type'] === 'Gene' && isProjectBoundGene(asset));
}