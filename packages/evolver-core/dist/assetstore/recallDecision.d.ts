type RollbackDecision = {
    status: 'hold';
    releaseAllowed: false;
} | {
    status: 'rolled_back';
    releaseAllowed: true;
};
interface OwnerDecision {
    remove: string[];
    retain: string[];
}
export type RecallDecisionVerification = {
    version: 1;
    gene_asset_id: string;
    source: 'caller_snapshot';
} & ({
    kind: 'rollback';
    decision: RollbackDecision;
} | {
    kind: 'runner-owner';
    decision: OwnerDecision;
});
/** Assesses caller-supplied facts without certifying host state or authorizing an operation. */
export declare function evaluateRecallDecision(input: unknown): RecallDecisionVerification | undefined;
export {};