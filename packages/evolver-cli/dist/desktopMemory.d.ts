import { assetstore, events, hub } from '@evomap/evolver-core';
type Obj = Record<string, unknown>;
export declare function publicationBlock(gene: Parameters<typeof hub.sanitizeAsset>[0]): string | undefined;
export declare function searchTerms(prompt: string): string[];
export declare function relatedTerms(prompt: string): string[];
export declare function recallPage(library: Pick<assetstore.ExperienceLibrary, 'list'>): Promise<{
    items: ({
        assetId: string;
        title: string;
        state: "active";
        review: string;
        kind: "Gene";
        steps: string[];
        conditions: string[];
    } | {
        assetId?: undefined;
        title?: undefined;
        state?: undefined;
        review?: undefined;
        kind?: undefined;
        steps?: undefined;
        conditions?: undefined;
    })[];
    revision: string;
    hasMore: boolean;
} | undefined>;
export declare function grounded(answer: string, strategy: string[], evidence: unknown, audit: Obj): boolean;
export declare function substantiveChange(audit: Obj, prompt: string, answer: string, reference: string): boolean;
export declare function withDesktopAudit<T>(run: (audit: events.Ingestor) => Promise<T>): Promise<T>;
export declare function modelFailure(stage: 'draft' | 'review', result: import('./autoDistillLlm.js').LlmDistillRunnerResult): string;
export declare function deferredReview(input: Obj, draft: Obj, failure: unknown): {
    status: string;
    reason: string;
    checkpoint: {
        type: unknown;
        id: unknown;
        summary: unknown;
        signals_match: unknown;
        strategy: unknown;
        evidence: string;
        method: unknown;
    };
};
export declare function runDesktopMemory(operation: string): Promise<number>;
export {};