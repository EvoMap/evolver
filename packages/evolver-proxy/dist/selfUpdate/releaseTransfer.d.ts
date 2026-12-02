type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;
export declare const RELEASE_TRANSFER_CEILING_MS: number;
export declare function fetchReleaseText(url: string, fetchFn: FetchFn, maxBytes: number): Promise<string>;
export declare function fetchReleaseBytes(url: string, fetchFn: FetchFn, maxBytes: number): Promise<ArrayBuffer>;
export {};