import { hub as hubNs, mailbox, reference } from '@evomap/evolver-core';
import type { BountyConsent } from './bountyConsent.js';
export interface BountyRouteDeps {
    hub: hubNs.HubCapability;
    hubMode: 'public' | 'private' | undefined;
    shadowMode: boolean;
    referenceScope: reference.ReferenceScope | undefined;
    budget: hubNs.BountyBudgetGuard;
    consent: BountyConsent;
    ipcToken: string;
    nodeId: () => string | undefined;
    sanitizeEnv: Record<string, string | undefined>;
    now: () => number;
    hubAuthFailed: () => boolean;
    markHubAuthFailed: (error: unknown) => void;
    hubAuthFailureBody: (extra?: Record<string, unknown>) => Record<string, unknown>;
    isAuthError: (error: unknown) => boolean;
    formatError: (error: unknown) => string;
    reviewUnavailable: () => boolean;
    admitAsset: (asset: hubNs.AssetRecord) => boolean;
}
export declare function createMailboxBountyBudgetStore(store: mailbox.MailboxStore, runtimeNamespace?: string): hubNs.BountyBudgetStore;
export declare function handleBountyRoute(ctx: mailbox.IpcRouteContext, deps: BountyRouteDeps): Promise<boolean>;