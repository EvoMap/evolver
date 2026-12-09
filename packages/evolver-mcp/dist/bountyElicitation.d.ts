import { hub } from '@evomap/evolver-core';
type FormRequest = {
    jsonrpc: '2.0';
    id: string;
    method: 'elicitation/create';
    params: Record<string, unknown>;
};
export declare function supportsBountyElicitation(params: Record<string, unknown>): boolean;
export declare class BountyElicitation {
    private readonly send;
    private pending?;
    constructor(send: (request: FormRequest) => void);
    confirm(preview: hub.BountyPreview, signal: AbortSignal): Promise<void>;
    receive(message: Record<string, unknown>): boolean;
    private ask;
}
export {};