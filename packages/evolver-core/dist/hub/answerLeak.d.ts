/**
 * The values an answer consists of, as a Gene must not carry them: its distinctive numbers (decimals, integers of
 * three or more digits that are not years), its entity names (underscore, CamelCase or a run of capitalised words; not lowercase field names),
 * and its short list items shaped like a name (an underscore, an inner capital, or a run of capitalised words), minus
 * what `known` already names: the task statement, and the commands, checks and output the work went through, whose
 * status codes, error names and tools are the symptom a method is recalled by, not the result it handed back.
 */
export declare function answerValues(finalAnswer: string, known: string): string[];
export declare function valuesFound(values: readonly string[], texts: readonly string[]): string[];