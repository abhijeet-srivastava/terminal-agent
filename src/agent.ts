import type { AgentEvent } from "./events";
import type { Hooks } from "./hooks";
import type { Message } from "./message";
import type { Model } from "./model";
import type { Sandbox } from "./sandbox";
import type { SessionState } from "./session";
import type { InterruptedPolicies, ToolCall, ToolDefinition, ToolResult } from "./tools";

// Scaffold only. Every pending("...") marks something for you to decide and write.
// Find what is left with: grep -n "pending(" src/agent.ts

export type Limits = {
  maxTurns: number;
  maxContextTokens: number;
  summarizeAtTokens: number;
  maxCostUsd: number;
  maxToolOutputTokens: number;
};

// Values from CLAUDE.md.
export const DEFAULT_LIMITS: Limits = {
  maxTurns: 50,
  maxContextTokens: 200_000,
  summarizeAtTokens: 150_000,
  maxCostUsd: 5,
  maxToolOutputTokens: 4_000,
};

const interruptedPolicies: InterruptedPolicies = {
  read_file: "rerun",
  ripgrep: "rerun",
  edit_file: "report_unknown",
  run_shell: "report_unknown",
};

/** Append-only log behind events.jsonl. */
export interface EventLog {
  append(event: AgentEvent): Promise<void>;
}

export type AgentDeps = {
  model: Model;
  sandbox: Sandbox;
  log: EventLog;
  systemPrompt: string;
  limits: Limits;
  interruptedPolicies: InterruptedPolicies;
  hooks: Hooks;//Chain of hooks, with each preToolUse calling subsequent
};

export type LimitCheck = { ok: true } | { ok: false; reason: string };

export class Agent {
  private state: SessionState = "running";
  private messages: Message[] = [];
  private tools: ToolDefinition[] = [];
  private turn = 0;
  private contextTokens = 0;
  private totalCostUsd = 0;
  private readonly abort = new AbortController();

  constructor(private readonly deps: AgentDeps) {}

  /** Runs the whole session. The UI only ever sees the events yielded here. */
  async *run(task: string): AsyncGenerator<AgentEvent> {
    // DECISION 2: What must happen once, before the first turn?
    // DECISION 3: What ends the loop, and which outcome does each way out give?
    // DECISION 4: How do you make sure session_ended is always emitted, even if
    //             something throws?
    pending("run");
  }

  /** Runs one turn. Returns true if another turn is needed. */
  private async *runTurn(): AsyncGenerator<AgentEvent, boolean> {
    // DECISION 5: Put the turn's steps in order. Which happen once, and which
    //             repeat for each tool call?
    // DECISION 6: Where do you check for Ctrl-C? There is more than one place.
    pending("runTurn");
  }

  /** Calls the model once and builds the complete assistant message. */
  private async *callModel(): AsyncGenerator<
    AgentEvent,
    Extract<Message, { role: "assistant" }>
  > {
    // DECISION 7: What do you do with each ModelEvent type?
    // DECISION 8: How many retries when retryable is true, and how long between?
    // DECISION 9: What happens when the reason is "output_limit"?
    pending("callModel");
  }

  /** Takes one tool call from request to saved result. */
  private async *executeToolCall(
    call: ToolCall,
  ): AsyncGenerator<AgentEvent, ToolResult> {
    // DECISION 10: Is tool_start saved before or after the PreToolUse hooks?
    // DECISION 11: Are secrets hidden before or after the output is shortened?
    // DECISION 12: runTool throws when the connection drops. What happens next?
    pending("executeToolCall");
  }

  private checkLimits(): LimitCheck {
    // DECISION 13: Which limits end the session, and which one triggers a
    //              summary instead?
    return pending("checkLimits");
  }

  private shortenOutput(result: ToolResult): ToolResult {
    // DECISION 14: Which part do you keep: start, end or both? How does the
    //              model find out that something was cut?
    return pending("shortenOutput");
  }

  /** Saves an event if resume needs it. */
  private async record(event: AgentEvent): Promise<void> {
    // You already decided this one: turn your final save list into code.
    pending("record");
  }

  /** Called by the UI on each Ctrl-C. */
  async cancel(): Promise<void> {
    // DECISION 15: What does the first press do, and what does the second do?
    //              What if the session has already ended?
    pending("cancel");
  }
}

function pending(name: string): never {
  throw new Error(`Not implemented yet: ${name}`);
}
