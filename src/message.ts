import type {ToolCall, ToolResult} from "./tools";



export type Message = 
    | { role: "user"; content: string }
    | { 
        role: "assistant"; 
        content: string;
        toolCalls: ToolCall[];
    }
    | {
        role: "tool";
        toolCallId: string;
        result: ToolResult;
    };