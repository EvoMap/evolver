import type { SanitizedBountyFromMissRequest } from './bountyFallback.js';
export declare const BOUNTY_CONFIRMATION_REQUIRED = "bounty_confirmation_required";
export interface BountyPreview {
    request: Omit<SanitizedBountyFromMissRequest, 'idempotencyKey'>;
    mode: 'manual' | 'miss';
    hubMode: 'public' | 'private';
}
export declare class BountyConfirmationError extends Error {
    readonly code: string;
    constructor(code: string);
}
/** The authenticated local MCP host attests its interaction, using the existing IPC trust boundary. */
export declare function attestBountyConfirmation(ipcToken: string, challenge: string): string;