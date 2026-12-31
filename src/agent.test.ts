import { describe, expect, test } from "bun:test";
import {
  Agent,
  DEFAULT_LIMITS,
  type AgentDeps,
  type LimitCheck,
  type ModelReply,
  type TurnResult,
  interruptedPolicies,
} from "./agent";
import { CLEARED_NOTE } from "./clear-results";
import type { AgentEvent } from "./events";
import type { Hooks } from "./hooks";
import type { Message } from "./message";
import type { Model, ModelEvent, ModelInput } from "./model";
import { type RestoredSession, restoreSession } from "./restore";
import type { Sandbox, SandboxProvider } from "./sandbox";
import type { SavedState } from "./state";
import type { ToolCall, ToolResult } from "./tools";

type TestableAgent = {
  messages: Message[];
  abort: AbortController;
  callModel(): AsyncGenerator<AgentEvent, ModelReply>;
  runTurn(): AsyncGenerator<AgentEvent, TurnResult>;
  run(task: string): AsyncGenerator<AgentEvent>;
  resume: Agent["resume"];
  cancel(): Promise<void>;
  state: string;
  executeToolCall(call: ToolCall): AsyncGenerator<AgentEvent, ToolResult>;
  shortenOutput(result: ToolResult): ToolResult;
  turn: number;
  contextTokens: number;
  totalCostUsd: number;
  checkLimits(): LimitCheck;
  record(event: AgentEvent): Promise<void>;
};

function createAgent(
  savedEvents: AgentEvent[] = [],
  fakes: {
    hooks?: Partial<Hooks>;
    sandbox?: Partial<Sandbox>;
    model?: Model;
    sleep?: AgentDeps["sleep"];
    sandboxProvider?: Partial<SandboxProvider>;
    state?: AgentDeps["state"];
  } = {},
): TestableAgent {
  const deps = {
    ...fakes,
    interruptedPolicies,
    sessionId: "session-1",
    repo: "/repo",
    systemPrompt: "system prompt",
    limits: DEFAULT_LIMITS,
    log: {
      append: async (event: AgentEvent) => {
        savedEvents.push(event);
      },
    },
  } as unknown as AgentDeps;

  const agent = new Agent(deps);
  return agent as unknown as TestableAgent;
}

describe("Agent.checkLimits", () => {
  test("turn 49 continues and turn 50 stops", () => {
    const agent = createAgent();

    agent.turn = 49;
    expect(agent.checkLimits()).toEqual({ action: "continue" });

    agent.turn = 50;
    expect(agent.checkLimits()).toEqual({
      action: "stop",
      reason: "Turn limit reached (50/50)",
    });
  });

  test("cost of exactly $0.50 stops", () => {
    const agent = createAgent();

    agent.totalCostUsd = 0.5;

    expect(agent.checkLimits()).toEqual({
      action: "stop",
      reason: "Cost limit reached ($0.50 / $0.50)",
    });
  });

  test("context tokens continue, summarize, and stop at their boundaries", () => {
    const agent = createAgent();

    agent.contextTokens = 149_999;
    expect(agent.checkLimits()).toEqual({ action: "continue" });

    agent.contextTokens = 150_000;
    expect(agent.checkLimits()).toEqual({ action: "summarize" });

    agent.contextTokens = 200_000;
    expect(agent.checkLimits()).toEqual({
      action: "stop",
      reason: "Context limit reached (200000/200000 tokens)",
    });
  });

  test("over budget wins over summarization", () => {
    const agent = createAgent();

    agent.contextTokens = 150_000;
    agent.totalCostUsd = 0.51;

    expect(agent.checkLimits()).toEqual({
      action: "stop",
      reason: "Cost limit reached ($0.51 / $0.50)",
    });
  });
});

describe("Agent.shortenOutput", () => {
  const maxChars = DEFAULT_LIMITS.maxToolOutputTokens * 4;

  test("leaves short output unchanged", () => {
    const result: ToolResult = { ok: true, output: "done" };

    expect(createAgent().shortenOutput(result)).toEqual(result);
  });

  test("leaves output exactly at the limit unchanged", () => {
    const result: ToolResult = { ok: true, output: "x".repeat(maxChars) };

    expect(createAgent().shortenOutput(result)).toEqual(result);
  });

  test("shortens output one character over the limit", () => {
    const result: ToolResult = { ok: true, output: "x".repeat(maxChars + 1) };

    const { output } = createAgent().shortenOutput(result);

    expect(output).toContain("characters removed");
    expect(output.length).toBeLessThanOrEqual(maxChars);
  });

  test("keeps equal parts of the start and end, and counts what was removed", () => {
    const original = "a".repeat(50_000) + "b".repeat(50_000);

    const { output } = createAgent().shortenOutput({ ok: true, output: original });

    const match = output.match(/^(a+)\n\[\.\.\. (\d+) characters removed \.\.\.\]\n(b+)$/);
    expect(match).not.toBeNull();
    const [, start = "", removed = "", end = ""] = match ?? [];
    expect(start.length).toBe(end.length);
    expect(start.length + Number(removed) + end.length).toBe(original.length);
    expect(output.length).toBeLessThanOrEqual(maxChars);
  });

  test("keeps ok: false and does not change the original result", () => {
    const output = "x".repeat(maxChars * 2);
    const result: ToolResult = { ok: false, output };

    expect(createAgent().shortenOutput(result).ok).toBe(false);
    expect(result.output).toBe(output);
  });
});

describe("Agent.executeToolCall", () => {
  const call: ToolCall = { id: "call-1", name: "run_shell", input: { command: "env" } };

  /** Runs one call against fakes and collects everything it did. */
  async function runCall(options: {
    output?: string;
    preToolUse?: Hooks["preToolUse"];
    postToolUse?: Hooks["postToolUse"];
    runTool?: Sandbox["runTool"];
  }) {
    const saved: AgentEvent[] = [];
    const yielded: AgentEvent[] = [];
    let toolRuns = 0;
    const agent = createAgent(saved, {
      hooks: {
        preToolUse: options.preToolUse ?? (async () => ({ decision: "allowed" })),
        postToolUse:
          options.postToolUse ??
          (async ({ result }) => ({
            ...result,
            output: result.output.replaceAll("SECRET", "***"),
          })),
      },
      sandbox: {
        runTool: async (request) => {
          toolRuns++;
          if (options.runTool) return options.runTool(request);
          return { ok: true, output: options.output ?? "done" };
        },
      },
    });

    let error: unknown;
    try {
      for await (const event of agent.executeToolCall(call)) {
        // Anything that gets saved must already be saved when the UI sees it.
        if (event.type !== "tool_end") expect(saved).toContain(event);
        yielded.push(event);
      }
    } catch (caught) {
      error = caught;
    }
    return { agent, saved, yielded, error, toolRuns: () => toolRuns };
  }

  const types = (events: AgentEvent[]) => events.map((event) => event.type);

  test("saves tool_start then the message, and hides secrets everywhere", async () => {
    const run = await runCall({ output: "token=SECRET" });

    expect(run.error).toBeUndefined();
    expect(types(run.saved)).toEqual(["tool_start", "message"]);
    expect(types(run.yielded)).toEqual(["tool_start", "message", "tool_end"]);
    expect(run.agent.messages).toEqual([
      { role: "tool", toolCallId: "call-1", result: { ok: true, output: "token=***" } },
    ]);
    expect(JSON.stringify([run.saved, run.yielded])).not.toContain("SECRET");
  });

  test("hides secrets before shortening, so none is cut in half", async () => {
    const run = await runCall({ output: "SECRET".repeat(20_000) });

    const [message] = run.agent.messages;
    if (message?.role !== "tool") throw new Error("expected a tool message");
    expect(message.result.output).toContain("characters removed");
    expect(message.result.output).not.toMatch(/[A-Z]/);
  });

  test("a blocked call never runs, but still gets a result", async () => {
    const run = await runCall({
      preToolUse: async () => ({ decision: "blocked", reason: "too dangerous" }),
    });

    expect(run.toolRuns()).toBe(0);
    expect(types(run.saved) as string[]).toEqual(["tool_not_run", "message"]);
    // The display learns from this event what was blocked.
    const notRun = run.saved[0] as unknown as { input: unknown };
    expect(notRun.input).toBeDefined();
    expect(run.yielded.at(-1)).toMatchObject({ type: "tool_end", input: notRun.input });
    expect(run.agent.messages).toEqual([
      {
        role: "tool",
        toolCallId: "call-1",
        result: { ok: false, output: "Tool call blocked: too dangerous" },
      },
    ]);
  });

  test("a crashing preToolUse blocks the call", async () => {
    const run = await runCall({
      preToolUse: async () => {
        throw new Error("hook crashed");
      },
    });

    expect(run.error).toBeUndefined();
    expect(run.toolRuns()).toBe(0);
    expect(run.agent.messages[0]).toMatchObject({ role: "tool", result: { ok: false } });
  });

  test("a crashing postToolUse withholds the output and the hook's error", async () => {
    const run = await runCall({
      output: "token=SECRET",
      postToolUse: async ({ result }) => {
        throw new Error(`could not clean: ${result.output}`);
      },
    });

    expect(run.error).toBeUndefined();
    expect(run.toolRuns()).toBe(1);
    expect(JSON.stringify([run.saved, run.yielded])).not.toContain("SECRET");
    expect(JSON.stringify(run.agent.messages)).toContain("The tool ran");
  });
});

describe("Agent.callModel", () => {
  const done: ModelEvent = { type: "completed", reason: "finished" };
  const usage: ModelEvent = {
    type: "usage_changed",
    inputTokens: 100,
    outputTokens: 10,
    costUsd: 0.5,
  };
  const dropped: ModelEvent = {
    type: "error",
    error: new Error("connection lost"),
    retryable: true,
  };
  const piece = (text: string): ModelEvent => ({ type: "reply_text_piece", text });

  /** Each attempt streams the next script; the last script repeats. */
  function setUp(...scripts: ModelEvent[][]) {
    const saved: AgentEvent[] = [];
    const waits: number[] = [];
    const inputs: ModelInput[] = [];
    const agent = createAgent(saved, {
      model: {
        async *stream(input) {
          const script = scripts[Math.min(inputs.length, scripts.length - 1)] ?? [];
          inputs.push(input);
          yield* script;
        },
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    agent.turn = 1;
    return { agent, saved, waits, inputs };
  }

  async function drain(agent: TestableAgent) {
    const yielded: AgentEvent[] = [];
    const stream = agent.callModel();
    for (;;) {
      const next = await stream.next();
      if (next.done) return { yielded, reply: next.value };
      yielded.push(next.value);
    }
  }

  test("joins the text, collects tool calls, and saves one message", async () => {
    const { agent, saved } = setUp([
      piece("Let me "),
      piece("look."),
      { type: "tool_call", id: "a", name: "read_file", input: { path: "x" } },
      { type: "tool_call", id: "b", name: "ripgrep", input: { pattern: "y" } },
      usage,
      { type: "completed", reason: "tool_call" },
    ]);

    const { yielded, reply } = await drain(agent);

    const message: Message = {
      role: "assistant",
      content: "Let me look.",
      toolCalls: [
        { id: "a", name: "read_file", input: { path: "x" } },
        { id: "b", name: "ripgrep", input: { pattern: "y" } },
      ],
    };
    expect(reply).toEqual({ message, cutOff: false });
    expect(agent.messages).toEqual([message]);
    expect(saved.map((event) => event.type as string)).toEqual([
      "model_call_started",
      "usage_changed",
      "model_call_ended",
      "message",
    ]);
    expect(yielded.map((event) => event.type)).toEqual([
      "reply_text_piece",
      "reply_text_piece",
      "usage_changed",
      "message",
    ]);
  });

  test("adds up cost, but replaces the context size", async () => {
    const { agent } = setUp([usage, done]);

    await drain(agent);
    const { yielded } = await drain(agent);

    expect(yielded[0]).toEqual({
      type: "usage_changed",
      contextTokens: 110,
      inputTokens: 200,
      outputTokens: 20,
      totalCostUsd: 1,
    });
  });

  test("retries a dropped connection and discards the partial reply", async () => {
    const { agent, waits, inputs } = setUp([piece("Hal"), dropped], [piece("Hello"), done]);

    const { yielded, reply } = await drain(agent);

    expect(yielded.map((event) => event.type)).toEqual([
      "reply_text_piece",
      "reply_discarded",
      "reply_text_piece",
      "message",
    ]);
    expect(reply.message.content).toBe("Hello");
    expect(waits).toEqual([1_000]);
    expect(inputs[1]?.messages).toEqual([]);
  });

  test("gives up after three retries", async () => {
    const { agent, waits, inputs } = setUp([dropped]);

    await expect(drain(agent)).rejects.toThrow("connection lost");

    expect(waits).toEqual([1_000, 2_000, 4_000]);
    expect(inputs).toHaveLength(4);
    expect(agent.messages).toEqual([]);
  });

  test("waits as long as the provider asks, but not for minutes", async () => {
    const limited = (retryAfterMs: number): ModelEvent => ({ ...dropped, retryAfterMs });

    const short = setUp([limited(7_000)], [piece("Hello"), done]);
    await drain(short.agent);
    expect(short.waits).toEqual([7_000]);

    const long = setUp([limited(600_000)]);
    await expect(drain(long.agent)).rejects.toThrow("connection lost");
    expect(long.waits).toEqual([]);
  });

  test("does not retry a permanent error", async () => {
    const { agent, inputs } = setUp([
      { type: "error", error: new Error("invalid API key"), retryable: false },
    ]);

    await expect(drain(agent)).rejects.toThrow("invalid API key");
    expect(inputs).toHaveLength(1);
  });

  test("retries a stream that ends without completing", async () => {
    const { agent, inputs } = setUp([piece("Hal")], [piece("Hello"), done]);

    expect((await drain(agent)).reply.message.content).toBe("Hello");
    expect(inputs).toHaveLength(2);
  });

  test("a cut-off reply runs no tools and tells the model", async () => {
    const { agent } = setUp([
      piece("Editing"),
      { type: "tool_call", id: "a", name: "edit_file", input: {} },
      { type: "completed", reason: "output_limit" },
    ]);

    const { reply } = await drain(agent);

    expect(reply.cutOff).toBe(true);
    expect(agent.messages).toEqual([
      { role: "assistant", content: "Editing", toolCalls: [] },
      { role: "user", content: expect.stringContaining("cut off") },
    ]);
  });

  test("cancelling stops the reply without a retry", async () => {
    const { agent, waits, inputs } = setUp([piece("Hel"), dropped]);

    const stream = agent.callModel();
    await stream.next();
    agent.abort.abort();

    await expect(stream.next()).rejects.toThrow();
    expect(waits).toEqual([]);
    expect(inputs).toHaveLength(1);
    expect(agent.messages).toEqual([]);
  });
});

describe("Agent.runTurn", () => {
  const finished: ModelEvent[] = [
    { type: "reply_text_piece", text: "All done" },
    { type: "completed", reason: "finished" },
  ];
  const toolCall = (name: string, input: unknown = {}): ModelEvent[] => [
    { type: "tool_call", id: "call-1", name, input },
    { type: "completed", reason: "tool_call" },
  ];

  function setUp(options: {
    reply: ModelEvent[];
    runTool?: Sandbox["runTool"];
    commitTurn?: Sandbox["commitTurn"];
    diskBytes?: number;
    resume?: () => "ok" | "gone" | "error";
  }) {
    const saved: AgentEvent[] = [];
    const states: SavedState[] = [];
    const inputs: ModelInput[] = [];
    const counts = { runTool: 0, commit: 0, resume: 0 };
    const sandbox: Sandbox = {
      info: { id: "sandbox-1", worktreepath: "/work", branch: "agent/1", baseCommit: "base" },
      toolDefinitions: async () => [],
      runTool: async (request) => {
        counts.runTool++;
        return options.runTool?.(request) ?? { ok: true, output: "done" };
      },
      commitTurn: async (lastCommit) => {
        counts.commit++;
        return options.commitTurn ? options.commitTurn(lastCommit) : { commitHash: "abc" };
      },
      diskBytes: async () => options.diskBytes ?? 0,
      kill: async () => {},
    };
    const agent = createAgent(saved, {
      sandbox,
      sandboxProvider: {
        resume: async () => {
          counts.resume++;
          const outcome = options.resume?.() ?? "ok";
          if (outcome === "error") throw new Error("unreachable");
          return outcome === "ok" ? sandbox : null;
        },
      },
      hooks: {
        preToolUse: async () => ({ decision: "allowed" }),
        postToolUse: async ({ result }) => result,
      },
      model: {
        async *stream(input) {
          inputs.push(input);
          yield* options.reply;
        },
      },
      state: {
        save: async (state) => {
          states.push(state);
        },
      },
      sleep: async () => {},
    });
    agent.messages = [{ role: "user", content: "the task" }];
    return { agent, saved, states, inputs, counts };
  }

  async function drain(agent: TestableAgent) {
    const yielded: AgentEvent[] = [];
    const stream = agent.runTurn();
    for (;;) {
      const next = await stream.next();
      if (next.done) return { yielded, result: next.value };
      yielded.push(next.value);
    }
  }

  const failTimes = <T>(times: number, value: T) => async () => {
    if (times-- > 0) throw new Error("connection lost");
    return value;
  };

  test("no tool calls completes the session", async () => {
    const { agent, counts } = setUp({ reply: finished });

    expect((await drain(agent)).result).toEqual({ next: "completed" });
    expect(counts.commit).toBe(0);
  });

  test("a tool call runs, commits, saves state and continues", async () => {
    const { agent, states } = setUp({ reply: toolCall("read_file") });

    expect((await drain(agent)).result).toEqual({ next: "continue" });
    expect(agent.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(states).toEqual([
      {
        turn: 1,
        totalCostUsd: 0,
        plan: [],
        sandboxId: "sandbox-1",
        branch: "agent/1",
        baseCommit: "base",
        lastCommit: "abc",
      },
    ]);
  });

  test("a reached limit fails without calling the model", async () => {
    const { agent, inputs } = setUp({ reply: finished });
    agent.turn = 50;

    expect((await drain(agent)).result).toMatchObject({ next: "failed" });
    expect(inputs).toHaveLength(0);
  });

  test("a cut-off reply continues instead of completing", async () => {
    const { agent } = setUp({ reply: [{ type: "completed", reason: "output_limit" }] });

    expect((await drain(agent)).result).toEqual({ next: "continue" });
  });

  test("cancelling before a turn stops it", async () => {
    const { agent, inputs } = setUp({ reply: finished });
    agent.abort.abort();

    await expect(drain(agent)).rejects.toThrow();
    expect(inputs).toHaveLength(0);
  });

  test("a lost read-only call runs again after reconnecting", async () => {
    const { agent, counts } = setUp({
      reply: toolCall("read_file"),
      runTool: failTimes(1, { ok: true, output: "contents" }),
    });

    await drain(agent);

    expect(counts).toMatchObject({ runTool: 2, resume: 1 });
    expect(agent.messages.at(-1)).toMatchObject({ result: { ok: true, output: "contents" } });
  });

  test.each(["run_shell", "some_unknown_tool"])("a lost %s call is never repeated", async (name) => {
    const { agent, counts } = setUp({
      reply: toolCall(name),
      runTool: failTimes(1, { ok: true, output: "ran twice" }),
    });

    await drain(agent);

    expect(counts.runTool).toBe(1);
    expect(agent.messages.at(-1)).toMatchObject({
      result: { ok: false, output: expect.stringContaining("may have finished") },
    });
  });

  test("a sandbox that is gone fails at once", async () => {
    const { agent, counts } = setUp({
      reply: toolCall("read_file"),
      runTool: failTimes(1, { ok: true, output: "" }),
      resume: () => "gone",
    });

    await expect(drain(agent)).rejects.toThrow("no longer exists");
    expect(counts.resume).toBe(1);
  });

  test("reconnecting gives up after three tries", async () => {
    const { agent, counts } = setUp({
      reply: toolCall("read_file"),
      runTool: failTimes(1, { ok: true, output: "" }),
      resume: () => "error",
    });

    await expect(drain(agent)).rejects.toThrow("after 3 tries");
    expect(counts.resume).toBe(3);
  });

  test("a failed commit is retried once", async () => {
    const { agent, states } = setUp({
      reply: toolCall("read_file"),
      commitTurn: failTimes(1, { commitHash: "def" }),
    });

    await drain(agent);
    expect(states[0]?.lastCommit).toBe("def");
  });

  test("a second failed commit ends the turn with an error", async () => {
    const { agent, counts, states } = setUp({
      reply: toolCall("read_file"),
      commitTurn: failTimes(2, { commitHash: "def" }),
    });

    await expect(drain(agent)).rejects.toThrow("connection lost");
    expect(counts.commit).toBe(2);
    expect(states).toEqual([]);
  });

  test("a sandbox that uses too much disk ends the session, after saving the turn", async () => {
    const { agent, states } = setUp({ reply: toolCall("read_file"), diskBytes: 12_300_000_000 });

    const { result } = await drain(agent);
    const reason = result.next === "failed" ? result.reason : "";
    expect(reason).toContain("Disk limit reached (12.3/10.0 GB)");
    expect(reason).toContain("docker rm --force sandbox-1");
    expect(states[0]?.lastCommit).toBe("abc");
  });

  test("update_plan changes the plan without using the sandbox", async () => {
    const items = [{ id: "1", text: "Fix the test", status: "in_progress" as const }];
    const { agent, counts, states } = setUp({ reply: toolCall("update_plan", { items }) });

    const { yielded } = await drain(agent);

    expect(yielded).toContainEqual({ type: "plan", items });
    expect(states[0]?.plan).toEqual(items);
    expect(counts.runTool).toBe(0);
  });

  test("an invalid plan is reported to the model", async () => {
    const { agent, states } = setUp({
      reply: toolCall("update_plan", { items: [{ id: "1", text: "x", status: "started" }] }),
    });

    await drain(agent);

    expect(agent.messages.at(-1)).toMatchObject({ result: { ok: false } });
    expect(states[0]?.plan).toEqual([]);
  });

  test("summarizing keeps the task and the last five turns", async () => {
    const { agent, saved, inputs } = setUp({ reply: finished });
    for (let turn = 1; turn <= 8; turn++) {
      const id = `call-${turn}`;
      agent.messages.push(
        { role: "assistant", content: `turn ${turn}`, toolCalls: [{ id, name: "git", input: {} }] },
        { role: "tool", toolCallId: id, result: { ok: true, output: "clean" } },
      );
    }
    const lastFiveTurns = agent.messages.slice(-10);
    agent.contextTokens = 150_000;

    const { yielded } = await drain(agent);

    expect(inputs).toHaveLength(2);
    expect(inputs[0]?.messages[0]?.role).toBe("user");
    expect(JSON.stringify(inputs[0]?.messages)).toContain("turn 3");
    expect(JSON.stringify(inputs[0]?.messages)).not.toContain("turn 4");
    expect(inputs[1]?.messages).toEqual([
      { role: "user", content: "the task" },
      { role: "user", content: expect.stringContaining("Summary of earlier work") },
      ...lastFiveTurns,
    ]);
    expect(saved).toContainEqual({
      type: "history_summarized",
      summary: expect.any(String),
      keptMessages: 10,
    });
    // The summary itself is not shown as a reply; only the real reply is.
    expect(yielded.filter((event) => event.type === "reply_text_piece")).toHaveLength(1);
  });

  describe("clearing old tool results", () => {
    /** A session with this many turns, each with one tool result of this many characters. */
    function withTurns(turns: number, chars: number, contextTokens: number) {
      const test = setUp({ reply: finished });
      for (let turn = 1; turn <= turns; turn++) {
        const id = `call-${turn}`;
        test.agent.messages.push(
          { role: "assistant", content: `turn ${turn}`, toolCalls: [{ id, name: "git", input: {} }] },
          { role: "tool", toolCallId: id, result: { ok: turn % 2 === 0, output: "x".repeat(chars) } },
        );
      }
      test.agent.contextTokens = contextTokens;
      const before = [...test.agent.messages];
      // What restore.ts would read from disk: the history so far, then what is saved now.
      const restored = () =>
        restoreSession([
          ...before.map((message): AgentEvent => ({ type: "message", message })),
          ...test.saved,
        ]);
      return { ...test, before, restored };
    }

    test("keeps the last ten turns and matches a restored session", async () => {
      const { agent, saved, inputs, before, restored } = withTurns(15, 10_000, 30_000);

      const { yielded } = await drain(agent);

      const event: AgentEvent = { type: "tool_results_cleared", keptMessages: 20 };
      expect(saved).toContainEqual(event);
      expect(yielded).toContainEqual(event);
      const sent = inputs[0]!.messages;
      expect(sent.slice(-20)).toEqual(before.slice(-20));
      expect(sent.slice(0, -20)).toEqual(
        before.slice(0, -20).map((message) =>
          message.role === "tool"
            ? { ...message, result: { ok: message.result.ok, output: CLEARED_NOTE } }
            : message,
        ),
      );
      expect(restored()?.messages).toEqual(agent.messages);
    });

    test("does nothing below the context size, or if too little is freed", async () => {
      for (const { agent, saved, inputs, before } of [
        withTurns(15, 10_000, 29_999),
        withTurns(15, 7_000, 100_000),
        withTurns(10, 16_000, 100_000),
      ]) {
        await drain(agent);
        expect(inputs[0]?.messages).toEqual(before);
        expect(saved.some(({ type }) => type === "tool_results_cleared")).toBe(false);
      }
    });

    test("doesn't touch the history again until enough new results are old", async () => {
      const { agent, saved, inputs } = withTurns(15, 10_000, 100_000);
      await drain(agent);
      agent.contextTokens = 100_000;
      await drain(agent);

      expect(inputs[1]!.messages.slice(0, inputs[0]!.messages.length)).toEqual(inputs[0]!.messages);
      expect(saved.filter(({ type }) => type === "tool_results_cleared")).toHaveLength(1);
    });

    test("replaces a summary if it makes enough room", async () => {
      const { agent, saved, inputs } = withTurns(15, 10_000, 150_000);
      await drain(agent);
      expect(inputs).toHaveLength(1);
      expect(saved.some(({ type }) => type === "history_summarized")).toBe(false);
    });

    test("is followed by a summary if the context is still too large", async () => {
      const { agent, saved, inputs, restored } = withTurns(15, 10_000, 199_000);
      await drain(agent);
      expect(inputs).toHaveLength(2);
      const types = saved.map(({ type }) => type);
      expect(types.indexOf("history_summarized")).toBeGreaterThan(types.indexOf("tool_results_cleared"));
      expect(types).toContain("tool_results_cleared");
      expect(restored()?.messages).toEqual(agent.messages);
    });
  });
});

describe("Agent.run and Agent.cancel", () => {
  const readFile: ModelEvent[] = [
    { type: "tool_call", id: "call-1", name: "read_file", input: {} },
    { type: "completed", reason: "tool_call" },
  ];
  const finished: ModelEvent[] = [
    { type: "reply_text_piece", text: "All done" },
    { type: "completed", reason: "finished" },
  ];

  /** Each turn uses the next reply; the last one repeats. */
  function setUp(
    replies: ModelEvent[][],
    options: { runTool?: Sandbox["runTool"]; hooks?: Partial<Hooks> } = {},
  ) {
    const saved: AgentEvent[] = [];
    const inputs: ModelInput[] = [];
    const ended: string[] = [];
    const counts = { kill: 0, commit: 0 };
    const agent = createAgent(saved, {
      sandbox: {
        info: { id: "sandbox-1", worktreepath: "/work", branch: "agent/1", baseCommit: "base" },
        toolDefinitions: async () =>
          ["read_file", "update_plan"].map((name) => ({
            name,
            description: "from the sandbox",
            inputSchema: {},
          })),
        runTool: options.runTool ?? (async () => ({ ok: true, output: "contents" })),
        commitTurn: async () => {
          counts.commit++;
          return null;
        },
        diskBytes: async () => 0,
        kill: async () => {
          counts.kill++;
        },
      },
      hooks: {
        sessionStart: async () => {},
        sessionEnd: async ({ state }) => {
          ended.push(state);
        },
        preToolUse: async () => ({ decision: "allowed" }),
        postToolUse: async ({ result }) => result,
        ...options.hooks,
      },
      model: {
        async *stream(input) {
          const reply = replies[Math.min(inputs.length, replies.length - 1)] ?? [];
          inputs.push(input);
          yield* reply;
        },
      },
      state: { save: async () => {} },
      sleep: async () => {},
    });
    return { agent, saved, inputs, ended, counts };
  }

  async function collect(agent: TestableAgent) {
    const events: AgentEvent[] = [];
    for await (const event of agent.run("fix the test")) events.push(event);
    return events;
  }

  test("runs turns until the model is finished", async () => {
    const { agent, saved, inputs, ended, counts } = setUp([readFile, finished]);

    const events = await collect(agent);

    expect(agent.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(events.at(-1)).toEqual({ type: "session_ended", outcome: "completed" });
    expect(saved.at(-1)).toEqual({ type: "session_ended", outcome: "completed" });
    expect(inputs).toHaveLength(2);
    expect(ended).toEqual(["completed"]);
    expect(counts.kill).toBe(1);
  });

  test("the sandbox can't replace update_plan", async () => {
    const { agent, inputs } = setUp([finished]);

    await collect(agent);

    const tools = inputs[0]?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual(["read_file", "update_plan"]);
    expect(tools[1]?.description).not.toBe("from the sandbox");
  });

  test("an endless task stops at 50 turns and keeps the sandbox", async () => {
    const { agent, inputs, counts } = setUp([readFile]);

    const events = await collect(agent);

    expect(events.at(-1)).toEqual({
      type: "session_ended",
      outcome: "failed",
      reason: "Turn limit reached (50/50)",
    });
    expect(inputs).toHaveLength(50);
    expect(counts.kill).toBe(0);
  });

  test("a crashing sessionStart hook fails the session before any model call", async () => {
    const { agent, inputs, ended } = setUp([finished], {
      hooks: {
        sessionStart: async () => {
          throw new Error("setup failed");
        },
      },
    });

    expect(await collect(agent)).toEqual([
      { type: "session_ended", outcome: "failed", reason: "setup failed" },
    ]);
    expect(inputs).toHaveLength(0);
    expect(ended).toEqual(["failed"]);
  });

  test("a crashing sessionEnd hook does not change the outcome", async () => {
    const { agent } = setUp([finished], {
      hooks: {
        sessionEnd: async () => {
          throw new Error("hook crashed");
        },
      },
    });

    expect((await collect(agent)).at(-1)).toMatchObject({ outcome: "completed" });
  });

  test("the first Ctrl-C waits for the tool, then commits and cancels", async () => {
    const running = Promise.withResolvers<void>();
    const toolStopped = Promise.withResolvers<void>();
    const { agent, counts, ended } = setUp([readFile], {
      runTool: async ({ signal }) => {
        running.resolve();
        await toolStopped.promise;
        signal.throwIfAborted();
        return { ok: true, output: "" };
      },
    });

    const events = collect(agent);
    await running.promise;
    await agent.cancel();
    expect(agent.state).toBe("cancelling");
    expect(ended).toEqual([]);

    toolStopped.resolve();
    expect((await events).at(-1)).toEqual({ type: "session_ended", outcome: "cancelled" });
    expect(agent.state).toBe("cancelled");
    expect(counts).toEqual({ kill: 0, commit: 1 });
  });

  test("the second Ctrl-C kills a tool that ignores the first", async () => {
    const running = Promise.withResolvers<void>();
    const { agent, counts } = setUp([readFile], {
      runTool: () => {
        running.resolve();
        return new Promise(() => {});
      },
    });

    const events = collect(agent);
    await running.promise;
    await agent.cancel();
    await agent.cancel();

    expect((await events).at(-1)).toEqual({ type: "session_ended", outcome: "cancelled" });
    expect(counts).toEqual({ kill: 1, commit: 0 });
  });

  test("Ctrl-C after the session has ended does nothing", async () => {
    const { agent, counts } = setUp([finished]);
    await collect(agent);

    await agent.cancel();

    expect(agent.state).toBe("completed");
    expect(counts.kill).toBe(1);
  });

  test("a UI that stops reading still ends the session as cancelled", async () => {
    const { agent, saved, ended } = setUp([readFile]);

    for await (const event of agent.run("fix the test")) {
      if (event.type === "tool_start") break;
    }

    expect(saved.at(-1)).toEqual({ type: "session_ended", outcome: "cancelled" });
    expect(ended).toEqual(["cancelled"]);
  });
});

describe("Agent.resume", () => {
  const calls: ToolCall[] = [
    { id: "call-1", name: "run_shell", input: { command: "one" } },
    { id: "call-2", name: "read_file", input: { path: "two" } },
    { id: "call-3", name: "run_shell", input: { command: "three" } },
  ];
  const reply: AgentEvent[] = [
    { type: "message", message: { role: "user", content: "the task" } },
    { type: "turn_started", turn: 1 },
    { type: "message", message: { role: "assistant", content: "", toolCalls: calls } },
  ];
  const start = (call: ToolCall): AgentEvent => ({ type: "tool_start", ...call });
  const result = (id: string): AgentEvent => ({
    type: "message",
    message: { role: "tool", toolCallId: id, result: { ok: true, output: "saved" } },
  });

  /** Resumes from the log. The model then calls no tool, which ends the session. */
  async function resume(
    log: AgentEvent[],
    options: { runStoppedCalls?: boolean; change?: Partial<RestoredSession> } = {},
  ) {
    const saved: AgentEvent[] = [];
    const states: SavedState[] = [];
    const inputs: ModelInput[] = [];
    const ran: string[] = [];
    const commits: (string | null)[] = [];
    let kills = 0;
    const agent = createAgent(saved, {
      sandbox: {
        info: { id: "sandbox-1", worktreepath: "/work", branch: "agent/1", baseCommit: "base" },
        toolDefinitions: async () => [],
        runTool: async ({ toolCall }) => {
          ran.push(toolCall.id);
          return { ok: true, output: "ran now" };
        },
        commitTurn: async (lastCommit) => {
          commits.push(lastCommit);
          return null;
        },
        diskBytes: async () => 0,
        kill: async () => {
          kills++;
        },
      },
      hooks: {
        sessionStart: async () => {},
        sessionEnd: async () => {},
        preToolUse: async () => ({ decision: "allowed" }),
        postToolUse: async ({ result }) => result,
      },
      model: {
        async *stream(input) {
          inputs.push(input);
          yield { type: "reply_text_piece", text: "Done" };
          yield { type: "completed", reason: "finished" };
        },
      },
      state: {
        save: async (state) => {
          states.push(state);
        },
      },
    });
    const session = restoreSession(log);
    if (!session) throw new Error("expected a session");
    const events: AgentEvent[] = [];
    const stream = agent.resume(
      { ...session, ...options.change },
      { lastCommit: "commit-1", runStoppedCalls: options.runStoppedCalls ?? true },
    );
    for await (const event of stream) events.push(event);
    const outputs = agent.messages.flatMap((m) => (m.role === "tool" ? [m.result.output] : []));
    return { agent, events, saved, states, inputs, ran, commits, outputs, kills: () => kills };
  }

  test("after a crash, runs only the calls that are safe to run", async () => {
    const { ran, outputs, inputs, commits, events } = await resume([
      ...reply,
      start(calls[0]!),
    ]);

    // call-1 may have changed something, so the model is told instead.
    expect(ran).toEqual(["call-2", "call-3"]);
    expect(outputs[0]).toContain("may have finished");
    expect(outputs.slice(1)).toEqual(["ran now", "ran now"]);
    // Every call has its result before the model is asked again.
    expect(inputs[0]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "tool"]);
    expect(commits).toEqual(["commit-1"]);
    expect(events[0]).toEqual({ type: "session_resumed" });
    expect(events.at(-1)).toEqual({ type: "session_ended", outcome: "completed" });
  });

  test("an interrupted read-only call runs again, and saved results are kept", async () => {
    const { ran, outputs } = await resume([
      ...reply,
      start(calls[0]!),
      result("call-1"),
      start(calls[1]!),
    ]);
    expect(ran).toEqual(["call-2", "call-3"]);
    expect(outputs[0]).toBe("saved");
  });

  test("declined calls don't run, and the model is told", async () => {
    const { ran, outputs } = await resume(
      [...reply, start(calls[0]!), result("call-1"), { type: "session_ended", outcome: "cancelled" }],
      { runStoppedCalls: false },
    );
    expect(ran).toEqual([]);
    expect(outputs[1]).toContain("never ran");
    expect(outputs[2]).toContain("never ran");
  });

  test("cost carries on, turns start again, and the sandbox ID is saved first", async () => {
    const { agent, events, states } = await resume(reply, {
      change: { turnsDone: 50, totalCostUsd: 0.3, plan: [{ id: "1", text: "a", status: "done" }] },
    });
    expect(agent.totalCostUsd).toBe(0.3);
    expect(agent.turn).toBe(1);
    expect(events.find((event) => event.type === "turn_started")).toEqual({ type: "turn_started", turn: 1 });
    expect(states[0]).toMatchObject({
      sandboxId: "sandbox-1",
      lastCommit: "commit-1",
      totalCostUsd: 0.3,
      plan: [{ text: "a" }],
    });
  });

  test("a session over its cost limit stops without calling the model", async () => {
    const { inputs, events } = await resume(reply, { change: { totalCostUsd: 0.5 } });
    expect(inputs).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ outcome: "failed" });
  });

  test("a session that hit the context limit summarizes instead of failing", async () => {
    const turns = [1, 2].flatMap((turn): AgentEvent[] => [
      { type: "turn_started", turn },
      { type: "message", message: { role: "assistant", content: "", toolCalls: [calls[1]!] } },
      result("call-2"),
    ]);
    const { events } = await resume([reply[0]!, ...turns], { change: { contextTokens: 250_000 } });
    expect(events.some((event) => event.type === "history_summarized")).toBe(true);
    expect(events.at(-1)).toMatchObject({ outcome: "completed" });
  });

  test("a finished session is only cleaned up", async () => {
    const { inputs, events, kills } = await resume([
      reply[0]!,
      { type: "message", message: { role: "assistant", content: "Done", toolCalls: [] } },
    ]);
    expect(inputs).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: "session_ended", outcome: "completed" });
    expect(kills()).toBe(1);
  });

  test("a cut-off reply is not a final answer", async () => {
    const { inputs } = await resume([
      reply[0]!,
      { type: "message", message: { role: "assistant", content: "Do", toolCalls: [] }, cutOff: true },
    ]);
    expect(inputs[0]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("cut off"),
    });
  });

  test("a session can be resumed again from what the resume saved", async () => {
    const log = [...reply, start(calls[0]!)];
    const { saved, agent } = await resume(log);
    const again = restoreSession([...log, ...saved]);
    expect(again?.messages).toEqual(agent.messages);
    expect(again).toMatchObject({ finished: true, pendingCalls: [], turnsDone: 2 });
  });
});

describe("Agent.record", () => {
  test("saves tool_start but not tool_end or reply_text_piece", async () => {
    const savedEvents: AgentEvent[] = [];
    const agent = createAgent(savedEvents);
    const toolStart: AgentEvent = {
      type: "tool_start",
      id: "call-1",
      name: "read_file",
      input: { path: "src/agent.ts" },
    };
    const toolEnd: AgentEvent = {
      type: "tool_end",
      id: "call-1",
      name: "read_file",
      input: { path: "src/agent.ts" },
      result: { ok: true, output: "done" },
    };
    const replyPiece: AgentEvent = {
      type: "reply_text_piece",
      turn: 1,
      text: "Working",
    };

    await agent.record(toolStart);
    await agent.record(toolEnd);
    await agent.record(replyPiece);

    expect(savedEvents).toEqual([toolStart]);
  });
});
