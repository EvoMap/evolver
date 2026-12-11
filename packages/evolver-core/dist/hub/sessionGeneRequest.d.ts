import { type PointAdmission } from './atomicPointGene.js';
import type { ConversationDistillInput, ConversationDistillOptions, ConversationDistillResult, PortabilityCheck } from './conversationDistiller.js';
import { type CompiledSessionGene } from './sessionGeneIr.js';
/** A plugin's session IR, atomic point or key method, compiled into the fields the conversation distiller already turns into a Gene. */
export interface SessionGeneRequest {
    input: ConversationDistillInput;
    opts: ConversationDistillOptions;
    compiled: CompiledSessionGene;
    portability: PortabilityCheck;
    metrics: Record<string, number>;
    point?: PointAdmission;
    /** How a stranger confirms the method worked, in words: the Gene's validation in place of this project's commands. */
    validationText?: string;
}
type Compilation = SessionGeneRequest | {
    rejection: ConversationDistillResult;
};
/** A request admitted one point at a time: deduped against stored points, with its own case kept as local evidence. */
export declare const isPointVersion: (version: unknown) => boolean;
/** The compiled request, why it cannot become a Gene, or undefined for a request that carries no IR. */
export declare function sessionGeneRequest(input: ConversationDistillInput, opts: ConversationDistillOptions): Compilation | undefined;
/** The free-form request's own diff still marks what only its project has. */
export declare function freeFormProvenance(input: ConversationDistillInput): PortabilityCheck['provenance'];
export {};