export interface ReviewHistoryRecord {
    at: number;
    rating: number;
    success: boolean;
}
export interface ReviewHistoryStore {
    has(assetId: string): boolean;
    mark(assetId: string, rec: ReviewHistoryRecord): void;
}
type ReviewReservation = {
    attemptId: string;
} | {
    reason: 'already_reviewed' | 'review_reconciliation_pending' | 'review_history_capacity';
};
export interface FileReviewHistoryOptions {
    max?: number;
    ttlMs?: number;
    now?: () => number;
}
/** File-backed cooldown and pending review ownership for one shared history. */
export declare class FileReviewHistory implements ReviewHistoryStore {
    private readonly path;
    private readonly max;
    private readonly ttlMs;
    private readonly now;
    constructor(path: string, opts?: number | FileReviewHistoryOptions);
    has(key: string): boolean;
    /** Claims one history key until the transport settles, without waiting for a competing request. */
    tryClaim(key: string): (() => void) | null;
    /** Persist the intent under the caller's per-key claim before it can contact the Hub. */
    reserve(key: string, assetId: string, record: ReviewHistoryRecord): ReviewReservation;
    /** Only the reservation that actually dispatched can replace or remove its intent. */
    settle(key: string, attemptId: string, record: ReviewHistoryRecord | null): boolean;
    mark(key: string, record: ReviewHistoryRecord): void;
    private isActive;
    private load;
    private update;
    private complete;
    private persist;
}
export {};