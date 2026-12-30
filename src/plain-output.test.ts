import { expect, test } from "bun:test";
import { PlainOutput } from "./plain-output";

function capture() {
  let text = "";
  return { output: new PlainOutput((piece) => (text += piece)), text: () => text };
}

test("starts a new line after streamed text", () => {
  const { output, text } = capture();
  output.show({ type: "reply_text_piece", turn: 1, text: "Look" });
  output.show({ type: "reply_text_piece", turn: 1, text: "ing" });
  output.show({ type: "tool_start", id: "1", name: "read_file", input: { path: "a.ts" } });
  expect(text()).toBe('Looking\n> read_file {"path":"a.ts"}\n');
});

test("shows a blocked call in full, and a normal call only once", () => {
  const { output, text } = capture();
  const command = `${"cd src && ".repeat(30)}rm -rf .`;
  const reason = `Tool call blocked: ${"too dangerous ".repeat(30)}end`;
  // A blocked call has no tool_start, only the tool_end that says it failed.
  output.show({
    type: "tool_end",
    id: "1",
    name: "run_shell",
    input: { command },
    result: { ok: false, output: reason },
  });
  // A normal call has a tool_start first, so its name is not shown again.
  output.show({ type: "tool_start", id: "2", name: "read_file", input: { path: "a.ts" } });
  output.show({
    type: "tool_end",
    id: "2",
    name: "read_file",
    input: { path: "a.ts" },
    result: { ok: true, output: `the file ${"x".repeat(200)}` },
  });
  expect(text()).toBe(
    [
      `> run_shell {"command":"${command}"}`,
      "  FAILED (run_shell)",
      `  | ${reason}`,
      '> read_file {"path":"a.ts"}',
      "  ok (read_file)",
      `  | the file ${"x".repeat(151)}...`,
    ].join("\n") + "\n",
  );
});

test("removes terminal control codes and shortens long output", () => {
  const { output, text } = capture();
  const lines = ["\x1b[2Jfirst", ...Array(10).fill("line")].join("\n");
  output.show({ type: "tool_end", id: "1", name: "run_shell", input: {}, result: { ok: true, output: lines } });
  expect(text()).not.toContain("\x1b");
  expect(text()).toContain("| [2Jfirst\n");
  expect(text()).toContain("... 3 more lines");
});

test("removes terminal control codes from tool names", () => {
  const { output, text } = capture();
  output.show({ type: "tool_start", id: "1", name: "a\x1b[2J", input: {} });
  output.show({ type: "tool_end", id: "1", name: "a\x1b[2J", input: {}, result: { ok: true, output: "" } });
  expect(text()).not.toContain("\x1b");
});

test("ends with the reason and the cost", () => {
  const { output, text } = capture();
  output.show({
    type: "usage_changed",
    contextTokens: 1,
    inputTokens: 1,
    outputTokens: 1,
    totalCostUsd: 0.0123,
  });
  output.show({ type: "session_ended", outcome: "failed", reason: "Turn limit reached" });
  expect(text()).toBe("\nSession failed: Turn limit reached. Cost: $0.0123\n");
});
