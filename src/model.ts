import type { Message } from "./message";
import type { ToolDefinition } from "./tools";

export type ModelInput = {
    system: string;
    messages: Message[],
    tools: ToolDefinition[];
    signal: AbortSignal;
};

export type ModelEvent = 
    | {type: "reply_text_piece"; text: string }
    | {
        type: "tool_call";
        id: string;
        name: string;
        input: unknown;
    }
    | {
        type: "usage_changed";
        inputTokens: number;
        outputTokens: number;
        costUsd: number;
    }
    | {type: "completed" , "reason": "output_limit" | "tool_call" | "finished" }
    | {type: "error"; error: Error; retryable: boolean };

export interface Model {
    stream(input: ModelInput): AsyncIterable<ModelEvent>;
}