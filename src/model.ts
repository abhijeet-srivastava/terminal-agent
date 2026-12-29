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
        // Sent at most once per call, with the totals for that call.
        type: "usage_changed";
        inputTokens: number;
        outputTokens: number;
        costUsd: number;
    }
    | {type: "completed" , "reason": "output_limit" | "tool_call" | "finished" }
    // retryAfterMs: how long the provider asked us to wait, if it said so.
    | {type: "error"; error: Error; retryable: boolean; retryAfterMs?: number };

export interface Model {
    stream(input: ModelInput): AsyncIterable<ModelEvent>;
}