import { type JsonCommandIo } from './jsonCommand.js';
type ModelOptions = {
    seed?: number;
    temperature?: number;
    maxOutputTokens?: number;
};
type ModelResult = {
    answer: string;
    usage: {
        input_tokens: number;
        output_tokens: number;
    } | null;
};
interface AssetDecisionDeps {
    stdin?: JsonCommandIo['stdin'];
    env?: NodeJS.ProcessEnv;
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    recall?: (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
    infer?: (text: string, options: ModelOptions, signal: AbortSignal) => Promise<ModelResult>;
}
export declare function runAssetDecision(argv: readonly string[], deps?: AssetDecisionDeps): Promise<number>;
export {};