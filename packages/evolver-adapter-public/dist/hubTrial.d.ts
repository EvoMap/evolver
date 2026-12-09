import type { hub } from '@evomap/evolver-core';
/** The trial a `/a2a/fetch` answer carries, if the Hub ran one on this recall; `rows` are the result rows the assets were read from. */
export declare function fetchTrialOf(body: Record<string, unknown>, rows: readonly hub.AssetRecord[]): hub.FetchTrial | undefined;
/** The `/a2a/trial-control` body, which the Hub refuses whole if it carries any other field. */
export declare function trialControlBody(report: hub.TrialControlReport): Record<string, unknown>;
export declare function trialControlReceipt(body: Record<string, unknown>): hub.TrialControlReceipt;