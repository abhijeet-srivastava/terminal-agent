import type { ToolResult } from "./tools";
import type { Message } from "./message";


export type TODO = {
    id: string;
    text: string;
    status: "pending"|"in_progress"|"done";
}

export type AgentEvent =
    | { type: "turn_started"; turn: number }
    | { type: "reply_text_piece"; turn: number; text: string }
    | { type: "reply_discarded"; turn: number } // clear this turn's partial text; a retry may follow
    | { type: "usage_changed"; contextTokens:number; inputTokens: number; outputTokens: number; totalCostUsd: number }
    | { type: "session_ended"; outcome: "completed" | "cancelled" }
    | { type: "session_ended"; outcome: "failed"; reason: string }
    // The turn count starts again from here. Everything else carries on.
    | { type: "session_resumed" }
    | { type: "plan"; items: TODO[] }
    // History is now: the task, this summary, then the last keptMessages messages.
    | { type: "history_summarized"; summary: string; keptMessages: number }
    | { type: "tool_start"; id:string; name:string; input:unknown;}
    | { type: "tool_end"; id:string; name:string; result:ToolResult;}
    // cutOff: the output limit cut this reply short, so it is not a final answer.
    | {type:"message"; message:Message; cutOff?: true}



