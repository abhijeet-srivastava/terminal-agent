import { expect, test } from "bun:test";
import type { AgentEvent } from "../events";
import { addNotice, initialState, reduce, type UiState } from "./state";

const run = (events: AgentEvent[], state = initialState()) => events.reduce(reduce, state);
const texts = (state: UiState) => state.log.map((entry) => entry.text);
const piece = (text: string): AgentEvent => ({ type: "reply_text_piece", turn: 1, text });
const replyDone: AgentEvent = {
  type: "message",
  message: { role: "assistant", content: "", toolCalls: [] },
};
const toolEnd = (name: string, ok: boolean, output: string, input: unknown = {}): AgentEvent => ({
  type: "tool_end",
  id: "1",
  name,
  input,
  result: { ok, output },
});
const numbered = (count: number) =>
  Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");

test("moves only finished reply lines to the log", () => {
  const state = run([piece("One\n\nTw"), piece("o\nThr")]);
  expect(texts(state)).toEqual(["One\n", "Two"]);
  expect(state.replyText).toBe("Thr");
});

test("moves the last reply line to the log when the reply is complete", () => {
  const state = run([piece("One\nTwo"), replyDone]);
  expect(texts(state)).toEqual(["One", "Two"]);
  expect(state.replyText).toBe("");
});

test("keeps a discarded reply, tells the user to ignore it, and starts the retry clean", () => {
  const state = run([piece("Half"), { type: "reply_discarded", turn: 1 }, piece("Again")]);
  expect(texts(state)).toEqual([
    "Half",
    "[The reply was interrupted. Ignore the partial text above.]",
  ]);
  expect(state.replyText).toBe("Again");
});

test("shows a tool as running, then logs it with its result", () => {
  const started = run([{ type: "tool_start", id: "1", name: "read_file", input: { path: "a.ts" } }]);
  expect(started.runningTool?.text).toBe('read_file {"path":"a.ts"}');
  expect(started.log).toEqual([]);

  const ended = run([toolEnd("read_file", true, "[lines 1-2 of 9]\na\nb")], started);
  expect(ended.runningTool).toBeNull();
  expect(texts(ended)).toEqual(['> read_file {"path":"a.ts"}', "  ok (read_file) lines 1-2 of 9"]);
});

test("shows a blocked call in full, though it has no tool_start", () => {
  const command = `${"cd src && ".repeat(30)}rm -rf .\x1b[2J`;
  const reason = `Tool call blocked: ${"too dangerous ".repeat(30)}end`;
  const state = run([toolEnd("run_shell", false, reason, { command })]);
  expect(texts(state)).toEqual([
    `> run_shell ${JSON.stringify({ command })}`,
    "  FAILED (run_shell)",
    `  | ${reason}`,
  ]);
  expect(texts(state).join()).not.toContain("\x1b");

  // Very long input is still cut, and so is a long line from a tool that ran.
  const huge = run([toolEnd("edit_file", false, "no", { text: "x".repeat(5000) })]);
  expect(texts(huge)[0]!.length).toBeLessThan(1100);
  const started = run([{ type: "tool_start", id: "1", name: "run_shell", input: {} }]);
  const ran = run([toolEnd("run_shell", false, "x".repeat(500))], started);
  expect(texts(ran).at(-1)!.length).toBeLessThan(200);
});

test.each([
  ["ripgrep", "No matches.", "  ok (ripgrep) No matches."],
  ["ripgrep", numbered(14), "  ok (ripgrep) 14 lines"],
  ["ripgrep", "a\n[... 90 characters removed ...]\nb", "  ok (ripgrep) at least 3 lines"],
  ["update_plan", "Plan updated.", "  ok (update_plan)"],
])("shows a successful %s in one line", (name, output, expected) => {
  expect(texts(run([toolEnd(name, true, output)])).slice(1)).toEqual([expected]);
});

test.each([
  [true, 8],
  [false, 20],
])("shows the end of the output (ok: %p, %p lines)", (ok, shown) => {
  const lines = texts(run([toolEnd("run_shell", ok, numbered(50))])).at(-1)!.split("\n");
  expect(lines[0]).toBe(`  | ... ${50 - shown} lines above`);
  expect(lines).toHaveLength(shown + 1);
  expect(lines.at(-1)).toBe("  | line 50");
});

test("removes terminal control codes from everything untrusted", () => {
  const state = run([
    piece("a\x1b[2J\n"),
    { type: "tool_start", id: "1", name: "run\x1b_shell", input: "\x1b" },
    toolEnd("run\x1b_shell", false, "b\x1b[2J\tc"),
    { type: "session_ended", outcome: "failed", reason: "d\x1b" },
  ]);
  expect(texts(state).join("\n")).not.toContain("\x1b");
  expect(texts(state)).toContain("  | b[2J  c");
});

test("when stopped, keeps the partial reply and says the tool was stopped", () => {
  const state = run([
    { type: "turn_started", turn: 1 },
    piece("Half"),
    { type: "tool_start", id: "1", name: "git", input: {} },
    { type: "session_ended", outcome: "cancelled" },
  ]);
  expect(texts(state).slice(1)).toEqual([
    "Half",
    "> git {}",
    "  stopped",
    "\nSession cancelled. Cost: $0.0000",
  ]);
  expect(state).toMatchObject({ working: false, runningTool: null, replyText: "" });
});

test("a resumed session starts with its saved plan and cost", () => {
  const plan = [{ id: "1", text: "Fix it", status: "pending" as const }];
  const state = run(
    [{ type: "session_resumed" }, { type: "session_ended", outcome: "completed" }],
    initialState({ plan, contextTokens: 5, costUsd: 0.25 }),
  );
  expect(state.plan).toEqual(plan);
  expect(texts(state).at(-1)).toBe("\nSession completed. Cost: $0.2500");
});

test("gives every log entry its own ID and never changes the old state", () => {
  const before = initialState();
  const after = addNotice(addNotice(before, "a"), "b");
  expect(before.log).toEqual([]);
  expect(after.log.map((entry) => entry.id)).toEqual([0, 1]);
});
