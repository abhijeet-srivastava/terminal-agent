import { describe, expect, test } from "bun:test";
import { Agent, type AgentDeps, DEFAULT_LIMITS, interruptedPolicies } from "./agent";
import type { SavedEvent } from "./events";
import type { Hooks } from "./hooks";
import type { ModelEvent } from "./model";
import { restoreSession } from "./restore";
import type { Sandbox } from "./sandbox";
import type { ToolCall } from "./tools";
import { buildTraces, type TraceSpan } from "./trace";

/** A log whose events are one second apart, so times are easy to check. */
function createLog() {
  const events: SavedEvent[] = [];
  const append = async (event: SavedEvent) => {
    events.push({ ...event, time: new Date(events.length * 1_000).toISOString() });
  };
  return { events, append };
}

type Script = {
  /** One list per model call. */
  replies: ModelEvent[][];
  runTool?: Sandbox["runTool"];
  hooks?: Partial<Hooks>;
  toolDefinitions?: Sandbox["toolDefinitions"];
  limits?: Partial<AgentDeps["limits"]>;
  diskBytes?: number;
};

function createAgent(log: AgentDeps["log"], script: Script): Agent {
  const replies = [...script.replies];
  const sandbox = {
    info: { id: "sandbox-1", worktreepath: "/work", branch: "agent/1", baseCommit: "base" },
    toolDefinitions: script.toolDefinitions ?? (async () => []),
    runTool: script.runTool ?? (async () => ({ ok: true, output: "tool output" })),
    commitTurn: async () => null,
    diskBytes: async () => script.diskBytes ?? 0,
    kill: async () => {},
  } as unknown as Sandbox;
  return new Agent({
    sessionId: "session-1",
    repo: "/repo",
    model: {
      name: "test-model",
      async *stream() {
        yield* replies.shift() ?? finish();
      },
    },
    sandbox,
    sandboxProvider: { resume: async () => sandbox } as unknown as AgentDeps["sandboxProvider"],
    log,
    state: { save: async () => {} },
    systemPrompt: "system prompt",
    limits: { ...DEFAULT_LIMITS, ...script.limits },
    interruptedPolicies,
    hooks: {
      sessionStart: async () => {},
      sessionEnd: async () => {},
      preToolUse: async () => ({ decision: "allowed" }),
      postToolUse: async ({ result }) => result,
      ...script.hooks,
    },
    sleep: async () => {},
  });
}

async function run(script: Script, log = createLog()) {
  for await (const _ of createAgent(log, script).run("the task"));
  return log;
}

async function resume(log: ReturnType<typeof createLog>, script: Script, runStoppedCalls = true) {
  const saved = restoreSession(log.events)!;
  const stream = createAgent(log, script).resume(saved, { lastCommit: null, runStoppedCalls });
  for await (const _ of stream);
}

const usage = (costUsd: number): ModelEvent => ({
  type: "usage_changed",
  inputTokens: 100,
  cachedInputTokens: 40,
  outputTokens: 10,
  costUsd,
});
const call = (id: string, name = "read_file"): ToolCall => ({ id, name, input: { path: id } });
const useTools = (...calls: ToolCall[]): ModelEvent[] => [
  usage(0.01),
  ...calls.map((c): ModelEvent => ({ type: "tool_call", ...c })),
  { type: "completed", reason: "tool_call" },
];
const finish = (): ModelEvent[] => [
  { type: "reply_text_piece", text: "All done" },
  usage(0.02),
  { type: "completed", reason: "finished" },
];
const busy: ModelEvent[] = [
  usage(0.005),
  { type: "error", error: new Error("busy"), retryable: true },
];

const all = (span: TraceSpan): TraceSpan[] => [span, ...span.children.flatMap(all)];
const ofKind = (root: TraceSpan, kind: TraceSpan["kind"]) =>
  all(root).filter((span) => span.kind === kind);
const outcomes = (root: TraceSpan) =>
  ofKind(root, "tool").map(({ facts }) => [facts.call_id, facts.outcome]);

function roots(events: SavedEvent[]): TraceSpan[] {
  return buildTraces(events).map(({ root }) => root!);
}

/** Keeps the events up to and including the first match, as a crash would. */
function crashAfter(log: ReturnType<typeof createLog>, match: (event: SavedEvent) => boolean) {
  log.events.length = log.events.findIndex(match) + 1;
}

describe("one run", () => {
  test("puts model calls and tools inside their turn", async () => {
    const { events } = await run({ replies: [useTools(call("a"), call("b")), finish()] });
    const [root] = roots(events);

    expect(root).toMatchObject({
      kind: "session",
      level: "ok",
      input: "the task",
      output: "All done",
      facts: { outcome: "completed" },
    });
    expect(root!.children.map(({ name }) => name)).toEqual(["turn 1", "turn 2"]);
    expect(root!.children.map((turn) => turn.children.map(({ name }) => name))).toEqual([
      ["model call", "read_file", "read_file"],
      ["model call"],
    ]);
    expect(ofKind(root!, "model")[0]!.model).toBe("test-model");
  });

  test("every span lies inside its parent, and has its own start and end", async () => {
    const { events } = await run({ replies: [useTools(call("a")), finish()] });
    const [root] = roots(events);

    for (const parent of all(root!)) {
      expect(parent.end.getTime()).toBeGreaterThan(parent.start.getTime());
      for (const child of parent.children) {
        expect(child.start.getTime()).toBeGreaterThanOrEqual(parent.start.getTime());
        expect(child.end.getTime()).toBeLessThanOrEqual(parent.end.getTime());
      }
    }
    // tool_start and its message are saved one after the other.
    const [tool] = ofKind(root!, "tool");
    expect(tool!.end.getTime() - tool!.start.getTime()).toBe(1_000);
  });

  test("turn totals include failed attempts and add up to the session's cost", async () => {
    const { events } = await run({ replies: [busy, useTools(call("a")), finish()] });
    const [root] = roots(events);

    expect(root!.children.map((turn) => turn.facts.cost_usd)).toEqual([
      expect.closeTo(0.015, 10),
      expect.closeTo(0.02, 10),
    ]);
    const lastUsage = events.findLast((event) => event.type === "usage_changed");
    expect(root!.facts.cost_usd).toBeCloseTo(lastUsage!.totalCostUsd, 10);
    expect(root!.facts).toMatchObject({
      input_tokens: 300,
      cached_input_tokens: 120,
      output_tokens: 30,
    });
  });

  test("each retry has its own span", async () => {
    const { events } = await run({ replies: [busy, finish()] });

    expect(ofKind(roots(events)[0]!, "model")).toMatchObject([
      { level: "error", problem: "busy" },
      { level: "ok" },
    ]);
  });

  test("a model call's input holds only what is new to the model", async () => {
    const { events } = await run({ replies: [useTools(call("a")), finish()] });
    const inputs = ofKind(roots(events)[0]!, "model").map((span) => span.newMessages);

    expect(inputs.map((messages) => messages?.map(({ role }) => role))).toEqual([
      ["user"],
      ["tool"],
    ]);
  });

  test("a cut-off reply is marked", async () => {
    const { events } = await run({
      replies: [[usage(0.01), { type: "completed", reason: "output_limit" }], finish()],
    });

    expect(ofKind(roots(events)[0]!, "model")[0]).toMatchObject({
      level: "warning",
      problem: "Cut off by the output limit",
    });
  });

  test("a summary is a model call of its own", async () => {
    const { events } = await run({
      replies: [
        useTools(call("a")),
        useTools(call("b")),
        [{ type: "reply_text_piece", text: "short version" }, ...finish().slice(1)],
        finish(),
      ],
      // Each call reports 110 tokens of context.
      limits: { summarizeAtTokens: 110 },
    });
    const summaries = ofKind(roots(events)[0]!, "model").filter(
      ({ facts }) => facts.purpose === "summary",
    );

    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries[0]!.output).toContain("Summary of earlier work");
  });

  test("a failed session says why", async () => {
    const { events } = await run({ replies: [useTools(call("a"))], limits: { maxTurns: 1 } });

    expect(roots(events)[0]).toMatchObject({
      level: "error",
      problem: "Turn limit reached (1/1)",
      facts: { outcome: "failed" },
    });
  });
});

describe("every tool call has one span", () => {
  test("when it works, fails, is blocked or runs on this machine", async () => {
    const calls = [call("ok"), call("fails"), call("blocked"), call("plan", "update_plan")];
    const { events } = await run({
      replies: [useTools(...calls), finish()],
      runTool: async ({ toolCall }) => ({ ok: toolCall.id !== "fails", output: "output" }),
      hooks: {
        preToolUse: async ({ toolCall }) =>
          toolCall.id === "blocked"
            ? { decision: "blocked", reason: "no" }
            : { decision: "allowed" },
      },
    });

    expect(outcomes(roots(events)[0]!)).toEqual([
      ["ok", "ok"],
      ["fails", "failed"],
      ["blocked", "blocked"],
      // The input is not a valid plan.
      ["plan", "failed"],
    ]);
  });

  test("when a later reply uses the same ID again", async () => {
    const { events } = await run({
      replies: [useTools(call("same")), useTools(call("same")), finish()],
    });

    expect(outcomes(roots(events)[0]!)).toEqual([
      ["same", "ok"],
      ["same", "ok"],
    ]);
  });

  test("when it was interrupted by a crash, and the resume only reports that", async () => {
    const log = await run({ replies: [useTools(call("a", "run_shell"), call("b")), finish()] });
    crashAfter(log, (event) => event.type === "tool_start");
    await resume(log, { replies: [finish()] });
    const [crashed, resumed] = roots(log.events);

    expect(outcomes(crashed!)).toEqual([["a", "interrupted"]]);
    // Only b runs now. The crashed run already has the span of a.
    expect(outcomes(resumed!)).toEqual([["b", "ok"]]);
  });

  test("when the user declines it on resume", async () => {
    const log = await run({ replies: [useTools(call("a"), call("b")), finish()] });
    crashAfter(log, (event) => event.type === "message" && event.message.role === "tool");
    await resume(log, { replies: [finish()] }, false);

    expect(outcomes(roots(log.events)[1]!)).toEqual([["b", "declined"]]);
  });
});

describe("several runs", () => {
  test("a crashed run is an error, and the resumed run is separate", async () => {
    const log = await run({ replies: [useTools(call("a")), finish()] });
    crashAfter(log, (event) => event.type === "model_call_started");
    await resume(log, { replies: [finish()] });
    const [crashed, resumed] = roots(log.events);

    expect(crashed).toMatchObject({ level: "error", facts: { outcome: "crashed" } });
    expect(ofKind(crashed!, "model")).toMatchObject([
      { level: "warning", problem: "Stopped before it finished" },
    ]);
    expect(resumed).toMatchObject({
      level: "ok",
      facts: { outcome: "completed", resumed: true, cost_usd: 0.02 },
    });
    expect(resumed!.input).toBeUndefined();
  });

  test("calls run while resuming, before the first turn, belong to the session", async () => {
    const log = await run({ replies: [useTools(call("a")), finish()] });
    crashAfter(log, (event) => event.type === "message" && event.message.role === "assistant");
    await resume(log, { replies: [finish()] });

    expect(roots(log.events)[1]!.children.map(({ kind }) => kind)).toEqual(["tool", "turn"]);
  });

  test("a resume that fails at once does not change the crashed run", async () => {
    const log = await run({ replies: [useTools(call("a")), finish()] });
    crashAfter(log, (event) => event.type === "turn_started");
    const before = roots(log.events)[0]!;
    await resume(log, {
      replies: [],
      toolDefinitions: async () => {
        throw new Error("sandbox broken");
      },
    });
    const [crashed, failed] = roots(log.events);

    expect(crashed).toEqual(before);
    expect(failed).toMatchObject({ problem: "sandbox broken", facts: { outcome: "failed" } });
  });

  test("Ctrl-C leaves a cancelled run, with the stopped call marked", async () => {
    const log = createLog();
    const agent = createAgent(log, {
      replies: [useTools(call("a"), call("b"))],
      runTool: async () => {
        void agent.cancel();
        return { ok: false, output: "stopped" };
      },
    });
    for await (const _ of agent.run("the task"));
    const [root] = roots(log.events);

    expect(root).toMatchObject({ level: "ok", facts: { outcome: "cancelled" } });
    // b never started, so it has no span until a resume settles it.
    expect(outcomes(root!)).toEqual([["a", "failed"]]);
  });

  test("a run saved without times can't be traced, but a later one can", async () => {
    const log = await run({ replies: [useTools(call("a")), finish()] });
    crashAfter(log, (event) => event.type === "turn_started");
    log.events.splice(
      0,
      log.events.length,
      ...log.events
        .filter((event) => event.type !== "run_started")
        .map(({ time: _, ...event }) => event as SavedEvent),
    );
    await resume(log, { replies: [finish()] });

    expect(buildTraces(log.events).map(({ run, root }) => [run, root !== null])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  test("a session without events has no traces", () => {
    expect(buildTraces([])).toEqual([]);
  });
});
