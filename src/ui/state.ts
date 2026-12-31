import type { AgentEvent, TODO } from "../events";
import { updatePlanTool } from "../plan";
import { notRunText, printable, shorten, toolText } from "../plain-output";
import type { ToolResult } from "../tools";

/** Tools whose successful output the user rarely needs to read. */
const BRIEF_TOOLS = new Set(["read_file", "ripgrep", updatePlanTool.name]);
const OK_LINES_SHOWN = 8;
const FAILED_LINES_SHOWN = 20;

export type LogKind = "turn" | "reply" | "tool" | "ok" | "error" | "output" | "notice";

/** Finished text. It is printed once and then belongs to the terminal's history. */
export type LogEntry = { id: number; kind: LogKind; text: string };

/** Everything the screen shows. */
export type UiState = {
  /** Only ever grows, because printed text can't be taken back. */
  log: LogEntry[];
  plan: TODO[];
  /** The line of the reply being written. Finished lines are already in the log. */
  replyText: string;
  runningTool: { id: string; text: string } | null;
  /** False before the first turn and after the end, when nothing is in progress. */
  working: boolean;
  turn: number;
  contextTokens: number;
  costUsd: number;
};

/** What a resumed session already has when the screen opens. */
export type SavedUi = Partial<Pick<UiState, "plan" | "contextTokens" | "costUsd">>;

export function initialState(saved: SavedUi = {}): UiState {
  return {
    log: [],
    plan: [],
    replyText: "",
    runningTool: null,
    working: false,
    turn: 0,
    contextTokens: 0,
    costUsd: 0,
    ...saved,
  };
}

/** The screen after an event. Pure, so it can be tested without a terminal. */
export function reduce(state: UiState, event: AgentEvent): UiState {
  switch (event.type) {
    case "turn_started":
      return add({ ...state, working: true, turn: event.turn }, "turn", `\nTurn ${event.turn}`);
    case "reply_text_piece":
      return addReplyText(state, clean(event.text));
    case "reply_discarded":
      return discardReply(state);
    case "message":
      // Tool results are shown by tool_end, and user messages are the agent's own notes.
      return event.message.role === "assistant" ? finishReply(state) : state;
    case "tool_start":
      return { ...state, runningTool: { id: event.id, text: toolText(event.name, event.input) } };
    case "tool_end": {
      // A call that never ran, such as a blocked one, has no tool_start.
      const { runningTool } = state;
      const ran = runningTool?.id === event.id;
      const text = ran ? runningTool.text : notRunText(event.name, event.input);
      const next = add({ ...state, runningTool: null }, "tool", `> ${text}`);
      return addToolResult(next, clean(event.name), event.result, ran);
    }
    case "plan":
      return { ...state, plan: event.items };
    case "usage_changed":
      return { ...state, contextTokens: event.contextTokens, costUsd: event.totalCostUsd };
    case "history_summarized":
      return addNotice(state, "[Older history was summarized to save space.]");
    case "tool_results_cleared":
      return addNotice(state, "[Old tool results were cleared to save space.]");
    case "session_resumed":
      return addNotice({ ...state, working: true }, "Session resumed.");
    case "session_ended": {
      // Ctrl-C can end the session in the middle of a reply or a tool.
      let next = finishReply(state);
      if (next.runningTool) {
        next = add(next, "tool", `> ${next.runningTool.text}`);
        next = add(next, "error", "  stopped");
      }
      const reason = event.outcome === "failed" ? `: ${clean(event.reason)}` : "";
      return add(
        { ...next, runningTool: null, working: false },
        event.outcome === "failed" ? "error" : "notice",
        `\nSession ${event.outcome}${reason}. Cost: $${state.costUsd.toFixed(4)}`,
      );
    }
    default: {
      const exhaustive: never = event;
      throw new Error(`Unknown agent event: ${String(exhaustive)}`);
    }
  }
}

/** Adds a line that comes from the program itself, not from the agent. */
export function addNotice(state: UiState, text: string): UiState {
  return add(state, "notice", text);
}

/** Moves finished lines to the log, so only the line being written is redrawn. */
function addReplyText(state: UiState, text: string): UiState {
  const all = state.replyText + text;
  const end = all.lastIndexOf("\n");
  if (end === -1) return { ...state, replyText: all };
  return add({ ...state, replyText: all.slice(end + 1) }, "reply", all.slice(0, end));
}

/** Lines already in the log can't be removed, so the user is told to ignore them. */
function discardReply(state: UiState): UiState {
  return addNotice(finishReply(state), "[The reply was interrupted. Ignore the partial text above.]");
}

/** Moves the last line to the log, because no newline follows it. */
function finishReply(state: UiState): UiState {
  const text = state.replyText.trimEnd();
  const next = { ...state, replyText: "" };
  return text === "" ? next : add(next, "reply", text);
}

/**
 * Shows little when a tool works, and the end of its output when it fails. If it never
 * ran, the output is our own message, such as why it was blocked, so no line is cut.
 */
function addToolResult(state: UiState, name: string, result: ToolResult, ran: boolean): UiState {
  const output = clean(result.output).trimEnd();
  const lines = output === "" ? [] : output.split("\n");
  if (result.ok && BRIEF_TOOLS.has(name)) {
    const brief = briefResult(name, lines);
    return add(state, "ok", `  ok (${name})${brief && ` ${brief}`}`);
  }

  const next = add(
    state,
    result.ok ? "ok" : "error",
    `  ${result.ok ? "ok" : "FAILED"} (${name})`,
  );
  // The end, because test runners and compilers print their summary last.
  const shown = lines.slice(-(result.ok ? OK_LINES_SHOWN : FAILED_LINES_SHOWN));
  if (shown.length === 0) return next;
  const hidden = lines.slice(0, lines.length - shown.length);
  const text = shown.map((line) => `  | ${ran ? shorten(line) : line}`);
  if (hidden.length > 0) text.unshift(`  | ... ${lineCount(hidden)} above`);
  return add(next, "output", text.join("\n"));
}

function briefResult(name: string, lines: string[]): string {
  // The plan box already shows it.
  if (name === updatePlanTool.name) return "";
  // read_file starts with a line such as "[lines 1-120 of 300]".
  const range = name === "read_file" && /^\[(lines \d+-\d+ of \d+)\]$/.exec(lines[0] ?? "")?.[1];
  if (range) return range;
  return lines.length === 1 ? shorten(lines[0]!.trim()) : lineCount(lines);
}

/** The agent may have cut the middle out of long output, so the real count is higher. */
function lineCount(lines: string[]): string {
  const cut = lines.some((line) => /^\[\.\.\. \d+ characters removed \.\.\.\]$/.test(line));
  return `${cut ? "at least " : ""}${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
}

function add(state: UiState, kind: LogKind, text: string): UiState {
  return { ...state, log: [...state.log, { id: state.log.length, kind, text }] };
}

/** Ink counts a tab as no width, which would break the layout, so tabs become spaces. */
function clean(text: string): string {
  return printable(text).replaceAll("\t", "  ");
}
