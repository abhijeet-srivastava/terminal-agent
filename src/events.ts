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
    // Old tool results before the last keptMessages messages are now only a note.
    | { type: "tool_results_cleared"; keptMessages: number }
    | { type: "tool_start"; id:string; name:string; input:unknown;}
    // Has the input too, because a call that never ran has no tool_start.
    | { type: "tool_end"; id:string; name:string; input:unknown; result:ToolResult;}
    // cutOff: the output limit cut this reply short, so it is not a final answer.
    | {type:"message"; message:Message; cutOff?: true}

/** Tokens and cost of a single model call, unlike the running totals in usage_changed. */
export type CallUsage = {
    inputTokens: number;
    /** The part of inputTokens the provider had cached, if it said so. */
    cachedInputTokens?: number;
    outputTokens: number;
    costUsd: number;
};

/** Saved only for traces. The UI never sees these, and resume ignores them. */
export type TraceEvent =
    // The first event of every run, new or resumed.
    | { type: "run_started" }
    | { type: "model_call_started"; purpose: "reply" | "summary"; model?: string }
    // Missing if the call was cancelled or the program crashed.
    | { type: "model_call_ended"; ok: true; cutOff: boolean; usage?: CallUsage }
    | { type: "model_call_ended"; ok: false; error: string; usage?: CallUsage }
    // Such a call has no tool_start, because it never ran.
    | { type: "tool_not_run"; id: string; name: string; input: unknown; reason: "blocked" | "declined" };

/** One line of events.jsonl. Sessions saved before traces existed have no times. */
export type SavedEvent = (AgentEvent | TraceEvent) & { time?: string };
