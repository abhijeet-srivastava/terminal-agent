import type { AgentEvent } from "./events";

const OUTPUT_LINES_SHOWN = 8;
const LINE_LENGTH_SHOWN = 160;

export const PLAN_MARKS = { pending: "[ ]", in_progress: "[>]", done: "[x]" };

/** Where a session is shown. */
export interface Output {
  show(event: AgentEvent): void;
  /** Prints a whole line from the program itself. */
  line(text: string): void;
  /** Must be called before anything else writes to the terminal. */
  close(): Promise<void>;
}

/** Shows a session as plain text, for pipes and CI, and outside a session. */
export class PlainOutput implements Output {
  private midLine = false;
  private costUsd = 0;
  /** Call names of starts already shown, so a blocked call isn't named twice. */
  private shownCalls = new Set<string>();

  constructor(private readonly write: (text: string) => void) {}

  show(event: AgentEvent): void {
    switch (event.type) {
      case "turn_started":
        this.line(`\n--- Turn ${event.turn} ---`);
        break;
      case "reply_text_piece": {
        const text = printable(event.text);
        if (text === "") break;
        this.write(text);
        this.midLine = !text.endsWith("\n");
        break;
      }
      case "reply_discarded":
        this.line("[The reply was interrupted. Ignore the partial text above.]");
        break;
      case "tool_start":
        this.shownCalls.add(event.id);
        this.line(`> ${toolText(event.name, event.input)}`);
        break;
      case "tool_end": {
        if (!this.shownCalls.has(event.id)) this.line(`> ${toolText(event.name, null)}`);
        this.shownCalls.delete(event.id);
        const lines = printable(event.result.output).trimEnd().split("\n");
        this.line(`  ${event.result.ok ? "ok" : "FAILED"} (${printable(event.name)})`);
        for (const line of lines.slice(0, OUTPUT_LINES_SHOWN)) this.line(`  | ${shorten(line)}`);
        const more = lines.length - OUTPUT_LINES_SHOWN;
        if (more > 0) this.line(`  | ... ${more} more lines`);
        break;
      }
      case "plan": {
        for (const { status, text } of event.items) {
          this.line(`  ${PLAN_MARKS[status]} ${printable(text)}`);
        }
        break;
      }
      case "history_summarized":
        this.line("[Older history was summarized to save space.]");
        break;
      case "usage_changed":
        this.costUsd = event.totalCostUsd;
        break;
      case "session_ended": {
        const reason = event.outcome === "failed" ? `: ${printable(event.reason)}` : "";
        this.line(`\nSession ${event.outcome}${reason}. Cost: $${this.costUsd.toFixed(4)}`);
        break;
      }
      case "session_resumed":
        this.line("\nSession resumed.");
        break;
      case "message":
        // Already shown piece by piece, or as a tool result.
        break;
      default: {
        const exhaustive: never = event;
        throw new Error(`Unknown agent event: ${String(exhaustive)}`);
      }
    }
  }

  /** Prints a whole line, ending a half-written one first. */
  line(text: string): void {
    this.write(`${this.midLine ? "\n" : ""}${text}\n`);
    this.midLine = false;
  }

  async close(): Promise<void> {}
}

/** Shows a tool by name and input. The input may be unknown for blocked calls. */
export function toolText(name: string, input: unknown): string {
  const text = input === null ? "" : shorten(printable(JSON.stringify(input) ?? ""));
  // The model chooses the name too, and it may not be a real tool.
  return text === "" ? printable(name) : `${printable(name)} ${text}`;
}

/** Removes control characters, so untrusted output can't control the terminal. */
export function printable(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function shorten(line: string): string {
  return line.length <= LINE_LENGTH_SHOWN ? line : `${line.slice(0, LINE_LENGTH_SHOWN)}...`;
}
