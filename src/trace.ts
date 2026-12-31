import type { CallUsage, SavedEvent } from "./events";
import type { Message } from "./message";

/**
 * One step of a session, with the steps inside it. It still holds raw content, so
 * trace-export.ts decides what may leave this machine.
 */
export type TraceSpan = {
  kind: "session" | "turn" | "model" | "tool";
  name: string;
  start: Date;
  end: Date;
  level: "ok" | "warning" | "error";
  /** Why the level is not ok. */
  problem?: string;
  model?: string;
  /** Only on model calls, so that Langfuse doesn't count the same tokens twice. */
  usage?: CallUsage;
  /** Only on model calls: what the model had not seen yet. */
  newMessages?: Message[];
  input?: unknown;
  output?: unknown;
  /** Facts without content, safe to send in any case. */
  facts: Record<string, string | number | boolean>;
  children: TraceSpan[];
};

/** One run of a session. Every resume starts another run. */
export type RunTrace = {
  /** Counts from 1. */
  run: number;
  /** Null if the run was saved without times, before traces existed. */
  root: TraceSpan | null;
};

/** Rebuilds what happened, and when, from events.jsonl. */
export function buildTraces(events: SavedEvent[]): RunTrace[] {
  return splitRuns(events).map((run, index) => ({
    run: index + 1,
    root: run.every(hasTime) ? buildRun(run) : null,
  }));
}

type TimedEvent = SavedEvent & { time: string };

function hasTime(event: SavedEvent): event is TimedEvent {
  return event.time !== undefined;
}

function splitRuns(events: SavedEvent[]): SavedEvent[][] {
  const runs: SavedEvent[][] = [];
  for (const event of events) {
    // Sessions from before traces existed have no run_started, and can't be traced.
    if (event.type === "run_started" || runs.length === 0) runs.push([]);
    runs.at(-1)!.push(event);
  }
  return runs;
}

function buildRun(events: TimedEvent[]): TraceSpan {
  const first = new Date(events[0]!.time);
  const last = new Date(events.at(-1)!.time);
  // Spans end at the last event unless something closes them earlier.
  const open = (kind: TraceSpan["kind"], name: string, start: Date): TraceSpan => ({
    kind,
    name,
    start,
    end: last,
    level: "ok",
    facts: {},
    children: [],
  });

  const root = open("session", "session", first);
  root.level = "error";
  root.problem = "The program stopped without ending the session";
  root.facts.outcome = "crashed";

  let turn: TraceSpan | null = null;
  let modelCall: TraceSpan | null = null;
  const tools = new Map<string, TraceSpan>();
  const unfinished = new Set<TraceSpan>();
  // What the model has not seen yet. Each call resends the whole history, so sending
  // all of it every time would make traces grow with the square of the turns.
  let newMessages: Message[] = [];

  const add = (span: TraceSpan): TraceSpan => {
    (turn ?? root).children.push(span);
    return span;
  };

  for (const event of events) {
    const time = new Date(event.time);
    switch (event.type) {
      case "session_resumed":
        root.facts.resumed = true;
        break;
      case "turn_started":
        if (turn) turn.end = time;
        turn = null;
        turn = add(open("turn", `turn ${event.turn}`, time));
        break;
      case "model_call_started":
        modelCall = add(open("model", "model call", time));
        modelCall.model = event.model;
        modelCall.facts.purpose = event.purpose;
        if (event.purpose === "reply") modelCall.newMessages = [...newMessages];
        unfinished.add(modelCall);
        break;
      case "model_call_ended":
        if (!modelCall) break;
        modelCall.end = time;
        modelCall.usage = event.usage;
        unfinished.delete(modelCall);
        if (!event.ok) {
          modelCall.level = "error";
          modelCall.problem = event.error;
        } else if (event.cutOff) {
          modelCall.level = "warning";
          modelCall.problem = "Cut off by the output limit";
        }
        break;
      case "history_summarized":
        if (modelCall) modelCall.output = event.summary;
        break;
      case "tool_results_cleared":
        if (turn) turn.facts.results_cleared = true;
        break;
      case "message": {
        const { message } = event;
        if (message.role === "assistant") {
          if (modelCall) modelCall.output = message;
          root.output = message.content;
          newMessages = [];
          break;
        }
        newMessages.push(message);
        if (message.role === "user") {
          // The first message of a new session is its task.
          if (!root.facts.resumed) root.input ??= message.content;
          break;
        }
        // No span here means the call was interrupted in an earlier run, which has it.
        const tool = tools.get(message.toolCallId);
        if (!tool) break;
        tools.delete(message.toolCallId);
        unfinished.delete(tool);
        tool.end = time;
        tool.output = message.result.output;
        tool.facts.output_characters = message.result.output.length;
        if (!message.result.ok && tool.level === "ok") {
          tool.level = "warning";
          tool.problem = "The tool failed";
          tool.facts.outcome = "failed";
        }
        break;
      }
      case "tool_start":
      case "tool_not_run": {
        const tool = add(open("tool", event.name, time));
        tool.input = event.input;
        tool.facts.call_id = event.id;
        tool.facts.outcome = "ok";
        if (event.type === "tool_not_run") {
          tool.level = "warning";
          tool.problem = event.reason === "blocked" ? "Blocked by a hook" : "Declined by the user";
          tool.facts.outcome = event.reason;
        }
        tools.set(event.id, tool);
        unfinished.add(tool);
        break;
      }
      case "session_ended":
        root.facts.outcome = event.outcome;
        root.level = event.outcome === "failed" ? "error" : "ok";
        root.problem = event.outcome === "failed" ? event.reason : undefined;
        break;
    }
  }

  for (const span of unfinished) {
    span.level = "warning";
    span.problem = "Stopped before it finished";
    span.facts.outcome = "interrupted";
  }
  addTotals(root);
  return root;
}

/** Adds the tokens and cost of the model calls inside each turn and the session. */
function addTotals(span: TraceSpan): CallUsage {
  const total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 };
  for (const usage of [span.usage, ...span.children.map(addTotals)]) {
    total.inputTokens += usage?.inputTokens ?? 0;
    total.cachedInputTokens += usage?.cachedInputTokens ?? 0;
    total.outputTokens += usage?.outputTokens ?? 0;
    total.costUsd += usage?.costUsd ?? 0;
  }
  if (span.kind === "session" || span.kind === "turn") {
    span.facts.input_tokens = total.inputTokens;
    span.facts.cached_input_tokens = total.cachedInputTokens;
    span.facts.output_tokens = total.outputTokens;
    span.facts.cost_usd = total.costUsd;
  }
  return total;
}
