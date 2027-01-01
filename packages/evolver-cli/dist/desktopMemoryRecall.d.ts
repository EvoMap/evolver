import { assetstore } from '@evomap/evolver-core';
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
export declare function runDesktopMemoryRecall(prompt: string, terms: string[], base: {
    schema: string;
    operation: string;
}, vectors: boolean): Promise<number>;