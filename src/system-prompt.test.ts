import { expect, test } from "bun:test";
import { systemPrompt } from "./system-prompt";

test("tells the agent how to see its whole change", () => {
  expect(systemPrompt("abc123")).toContain("`git diff abc123`");
});
