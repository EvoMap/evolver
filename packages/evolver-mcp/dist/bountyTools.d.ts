import { reference } from '@evomap/evolver-core';
import type { EvolverProxyClient } from './proxyClient.js';
import type { McpTool } from './tools.js';
export declare function buildBountyTools(proxy: EvolverProxyClient, sessionId: string, referenceScope: reference.ReferenceScope): McpTool[];