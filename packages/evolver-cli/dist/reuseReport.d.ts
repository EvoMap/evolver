import { events, assetstore } from '@evomap/evolver-core';
export interface ReuseReportDeps {
    /** Test seam: read root_events. Default reads the real root_events log. */
    readEvents?: (eventsPath?: string) => events.ReportEvent[];
    /** Store to resolve reuse-event ids and to list AntiGene assets for the #326 report. */
    store?: Pick<assetstore.AssetStoreProvider, 'get' | 'list'>;
    /** Review ledger to quarantine into or read from. Structural so fakes are trivial. */
    review?: {
        quarantine(assetId: string, reason?: string): unknown;
        approve?(assetId: string, by: string, reason: string): assetstore.ReviewRecord | undefined | Promise<assetstore.ReviewRecord | undefined>;
        get?(assetId: string): assetstore.ReviewRecord | null;
        records?(): assetstore.ReviewRecord[];
    };
    log?: (line: string) => void;
}
export declare function runReuseReport(argv: readonly string[], deps?: ReuseReportDeps): Promise<number>;
/** Registry-shaped handler (argv -> exit code). */
export declare const runReuseReportCommand: (argv: string[]) => Promise<number>;