import type { HubClientError } from './hubFetch.js';
export declare function asRecord(value: unknown): Record<string, unknown> | undefined;
export declare function strField(rec: Record<string, unknown>, ...keys: string[]): string | undefined;
export declare function numField(rec: Record<string, unknown>, ...keys: string[]): number | undefined;
export declare function clientErrorField(err: HubClientError, ...keys: string[]): string | undefined;
export declare function isRouteNotFound(err: HubClientError): boolean;
export declare function isRouteUnavailable(err: HubClientError): boolean;