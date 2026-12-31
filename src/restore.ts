import { clearOldResults } from "./clear-results";
import type { AgentEvent, SavedEvent, TODO } from "./events";
import type { Message } from "./message";
import { parsePlan, updatePlanTool } from "./plan";
import type { ToolCall } from "./tools";

export type SessionEnd = Extract<AgentEvent, { type: "session_ended" }>;

/** A tool call from the last reply that has no saved result. */
export type PendingCall = {
  call: ToolCall;
  /** It may have run, at least partly. If false, it certainly never ran. */
  started: boolean;
};

/** Everything the agent needs to continue a saved session. */
export type RestoredSession = {
  task: string;
  messages: Message[];
  plan: TODO[];
  /** Over the whole session, including earlier resumes. */
  turnsDone: number;
  contextTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  /** How the last run ended, or null if it crashed. */
  lastEnd: SessionEnd | null;
  /** The model already gave its final answer, so nothing is left to do. */
  finished: boolean;
  /** The last reply was cut off, and the model hasn't been told. */
  needsCutOffNotice: boolean;
  pendingCalls: PendingCall[];
  /** Ctrl-C stopped the pending calls, so ask the user before running them. */
  stoppedByUser: boolean;
};

/** Rebuilds a session from events.jsonl, or returns null if it has no task yet. */
export function restoreSession(events: SavedEvent[]): RestoredSession | null {
  let messages: Message[] = [];
  let plan: TODO[] = [];
  let turnsDone = 0;
  let usage = { contextTokens: 0, inputTokens: 0, outputTokens: 0, totalCostUsd: 0 };
  let lastEnd: SessionEnd | null = null;
  let stoppedByUser = false;
  let lastReplyCutOff = false;
  // Calls of the latest reply. IDs are only compared within one reply.
  let pending = new Map<string, PendingCall>();

  for (const event of events) {
    switch (event.type) {
      case "turn_started":
        turnsDone++;
        // Not cleared by session_resumed: if that resume crashed before the pending
        // calls were settled, the user must be asked again.
        stoppedByUser = false;
        break;
      case "usage_changed":
        usage = event;
        break;
      case "message": {
        const { message } = event;
        messages.push(message);
        if (message.role === "assistant") {
          lastReplyCutOff = event.cutOff === true;
          pending = new Map(message.toolCalls.map((call) => [call.id, { call, started: false }]));
        } else if (message.role === "tool") {
          const done = pending.get(message.toolCallId);
          pending.delete(message.toolCallId);
          if (done?.call.name === updatePlanTool.name && message.result.ok) {
            plan = parsePlan(done.call.input) ?? plan;
          }
        }
        break;
      }
      case "tool_start": {
        const started = pending.get(event.id);
        if (started) started.started = true;
        break;
      }
      case "history_summarized": {
        const [task] = messages;
        if (!task) throw new Error("The session's history was summarized before it had a task");
        messages = [
          task,
          { role: "user", content: event.summary },
          ...messages.slice(messages.length - event.keptMessages),
        ];
        // The last usage was for the summary call, not for the shorter history.
        usage = { ...usage, contextTokens: 0 };
        break;
      }
      case "tool_results_cleared": {
        const cleared = clearOldResults(messages, event.keptMessages);
        messages = cleared.messages;
        usage = { ...usage, contextTokens: Math.max(0, usage.contextTokens - cleared.freedTokens) };
        break;
      }
      case "session_ended":
        lastEnd = event;
        stoppedByUser ||= event.outcome === "cancelled";
        break;
      case "session_resumed":
        lastEnd = null;
        break;
    }
  }

  const [task] = messages;
  if (task?.role !== "user") return null;
  const last = messages.at(-1);
  const endsWithReply = last?.role === "assistant" && last.toolCalls.length === 0;
  return {
    task: task.content,
    messages,
    plan,
    turnsDone,
    contextTokens: usage.contextTokens,
    totalInputTokens: usage.inputTokens,
    totalOutputTokens: usage.outputTokens,
    totalCostUsd: usage.totalCostUsd,
    lastEnd,
    finished: endsWithReply && !lastReplyCutOff,
    needsCutOffNotice: endsWithReply && lastReplyCutOff,
    pendingCalls: [...pending.values()],
    stoppedByUser,
  };
}
