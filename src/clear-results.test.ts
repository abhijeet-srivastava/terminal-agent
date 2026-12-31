import { expect, test } from "bun:test";
import { CLEARED_NOTE, clearOldResults } from "./clear-results";
import type { Message } from "./message";

const tool = (toolCallId: string, chars: number, ok = true): Message => ({
  role: "tool",
  toolCallId,
  result: { ok, output: "x".repeat(chars) },
});
const reply: Message = {
  role: "assistant",
  content: "y".repeat(1_000),
  toolCalls: [{ id: "a", name: "git", input: { path: "z".repeat(1_000) } }],
};
const outputs = (messages: Message[]) =>
  messages.map((message) => (message.role === "tool" ? message.result : message));

test("clears long results, failed ones too, and nothing else", () => {
  const task: Message = { role: "user", content: "t".repeat(1_000) };
  const messages = [task, reply, tool("a", 5_000), tool("b", 5_000, false), tool("c", 199), tool("d", 200)];
  const result = clearOldResults(messages, 0);

  expect(outputs(result.messages)).toEqual([
    task,
    reply,
    { ok: true, output: CLEARED_NOTE },
    { ok: false, output: CLEARED_NOTE },
    { ok: true, output: "x".repeat(199) },
    { ok: true, output: CLEARED_NOTE },
  ]);
  expect(result.freedTokens).toBe(Math.floor((10_200 - 3 * CLEARED_NOTE.length) / 4));
});

test("keeps the last messages, and leaves the original history alone", () => {
  const messages = [reply, tool("a", 5_000), reply, tool("b", 5_000)];
  const result = clearOldResults(messages, 2);
  expect(result.messages.slice(-2)).toEqual(messages.slice(-2));
  expect(messages[1]).toEqual(tool("a", 5_000));
});

test("clearing twice frees nothing more", () => {
  const once = clearOldResults([reply, tool("a", 5_000)], 0);
  expect(clearOldResults(once.messages, 0)).toEqual({ messages: once.messages, freedTokens: 0 });
});
