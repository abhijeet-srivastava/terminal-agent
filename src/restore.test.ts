import { expect, test } from "bun:test";
import type { AgentEvent, TODO } from "./events";
import { restoreSession } from "./restore";
import { resumeSummary } from "./resume-summary";
import type { ToolCall } from "./tools";

const task: AgentEvent = { type: "message", message: { role: "user", content: "the task" } };
const turn = (n: number): AgentEvent => ({ type: "turn_started", turn: n });
const reply = (content: string, ...toolCalls: ToolCall[]): AgentEvent => ({
  type: "message",
  message: { role: "assistant", content, toolCalls },
});
const result = (id: string, ok = true): AgentEvent => ({
  type: "message",
  message: { role: "tool", toolCallId: id, result: { ok, output: "" } },
});
const shell: ToolCall = { id: "a", name: "run_shell", input: { command: "ls" } };
const read: ToolCall = { id: "b", name: "read_file", input: {} };
const start = (call: ToolCall): AgentEvent => ({ type: "tool_start", ...call });
const cancelled: AgentEvent = { type: "session_ended", outcome: "cancelled" };

function restore(...events: AgentEvent[]) {
  const session = restoreSession(events);
  if (!session) throw new Error("expected a session");
  return session;
}

test("a session without a task can't be restored", () => {
  expect(restoreSession([])).toBeNull();
  expect(restoreSession([{ type: "session_ended", outcome: "failed", reason: "x" }])).toBeNull();
});

test("a crash at each point of a turn leaves the right calls pending", () => {
  const states = (...events: AgentEvent[]) =>
    restore(task, ...events).pendingCalls.map(({ call, started }) => [call.id, started]);

  expect(states(turn(1))).toEqual([]);
  expect(states(turn(1), reply("", shell, read))).toEqual([["a", false], ["b", false]]);
  expect(states(turn(1), reply("", shell, read), start(shell))).toEqual([["a", true], ["b", false]]);
  expect(states(turn(1), reply("", shell, read), start(shell), result("a"))).toEqual([["b", false]]);
  expect(states(turn(1), reply("", shell), start(shell), result("a"))).toEqual([]);
  // An ID used again in a later reply is a different call.
  expect(states(reply("", shell), start(shell), result("a"), reply("", shell))).toEqual([["a", false]]);
});

test("only an uncut reply without tool calls finishes the session", () => {
  expect(restore(task, reply("Done")).finished).toBe(true);
  expect(restore(task, reply("", shell)).finished).toBe(false);
  const cut = restore(task, { ...reply("Do"), cutOff: true } as AgentEvent);
  expect(cut).toMatchObject({ finished: false, needsCutOffNotice: true });
});

test("keeps the totals, and counts turns from every run", () => {
  const usage: AgentEvent = {
    type: "usage_changed",
    contextTokens: 10,
    inputTokens: 20,
    outputTokens: 5,
    totalCostUsd: 0.2,
  };
  expect(restore(task, turn(1), turn(2), usage, { type: "session_resumed" }, turn(1))).toMatchObject({
    turnsDone: 3,
    contextTokens: 10,
    totalInputTokens: 20,
    totalOutputTokens: 5,
    totalCostUsd: 0.2,
  });
});

test("uses the last plan that was accepted", () => {
  const plan = (id: string, text: string): ToolCall => ({
    id,
    name: "update_plan",
    input: { items: [{ id: "1", text, status: "pending" }] satisfies TODO[] },
  });
  const session = restore(
    task,
    reply("", plan("a", "first")),
    result("a"),
    reply("", plan("b", "rejected")),
    result("b", false),
  );
  expect(session.plan).toEqual([{ id: "1", text: "first", status: "pending" }]);
});

test("rebuilds summarized history", () => {
  const session = restore(
    task,
    reply("one", shell),
    result("a"),
    reply("two", shell),
    result("a"),
    { type: "history_summarized", summary: "summary", keptMessages: 2 },
    reply("three"),
  );
  expect(session.messages.map((m) => (m.role === "tool" ? "result" : m.content))).toEqual([
    "the task",
    "summary",
    "two",
    "result",
    "three",
  ]);
});

test("asks about stopped calls until they are settled, even if a resume crashes", () => {
  const stopped = [task, turn(1), reply("", shell), cancelled];
  expect(restore(...stopped)).toMatchObject({ stoppedByUser: true, lastEnd: { outcome: "cancelled" } });
  expect(restore(...stopped, { type: "session_resumed" })).toMatchObject({
    stoppedByUser: true,
    lastEnd: null,
  });
  expect(
    restore(...stopped, { type: "session_resumed" }, result("a"), turn(1), reply("", shell)),
  ).toMatchObject({ stoppedByUser: false });
});

test("without a plan, the summary still says where it starts", () => {
  expect(resumeSummary(restore(task))).toContain("Starts with: the agent's next step");
  expect(resumeSummary(restore(task, reply("", shell)))).toContain("Starts with: the unfinished tool calls");
});

test("the summary shows what is done, what is pending and where it starts", () => {
  const items: TODO[] = [
    { id: "1", text: "Find the bug", status: "done" },
    { id: "2", text: "Fix\u001b[31m the bug", status: "in_progress" },
    { id: "3", text: "Run the tests", status: "pending" },
  ];
  const planCall: ToolCall = { id: "p", name: "update_plan", input: { items } };
  const text = resumeSummary(restore(task, turn(1), reply("", planCall, shell), result("p"), start(shell)));

  expect(text).toBe(
    [
      "Task: the task",
      "Last run: crashed",
      "So far: 1 turn, $0.0000, 1 of 3 plan items done",
      "Done:",
      "  [x] Find the bug",
      "Pending:",
      "  [>] Fix[31m the bug",
      "  [ ] Run the tests",
      "Starts with: Fix[31m the bug",
      "Unfinished tool calls:",
      '  > run_shell {"command":"ls"} (was interrupted)',
    ].join("\n"),
  );
});
