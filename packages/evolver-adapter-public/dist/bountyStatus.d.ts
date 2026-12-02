import { hub as hubNs } from '@evomap/evolver-core';
import type { PublicBountyDeps } from './bounties.js';
export declare function isWinningBountyCapsule(asset: hubNs.AssetRecord, assetId: string): boolean;
export declare function pollBountyResult(deps: Pick<PublicBountyDeps, 'http' | 'fetchAssetById'>, bountyId: string, options?: hubNs.BountyPollOptions): Promise<hubNs.BountyStatusResult>;