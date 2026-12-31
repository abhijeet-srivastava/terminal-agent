import type { Message } from "./message";
import type { ToolResult } from "./tools";

/** Rough estimate; an exact count would need the model's tokenizer. */
export const CHARS_PER_TOKEN = 4;

/** What the model sees in place of a cleared result. */
export const CLEARED_NOTE =
  "[Old output removed to save space. Run the tool again if you need it.]";

/** Shorter results stay, because the note would save almost nothing. */
const MIN_CLEARED_CHARS = 200;

function canClear({ output }: ToolResult): boolean {
  return output.length >= MIN_CLEARED_CHARS;
}

/**
 * Replaces the tool results before the last keptMessages messages with a note. Pure, and
 * shared with restore.ts, so that a resumed session gets exactly the same history.
 */
export function clearOldResults(
  messages: Message[],
  keptMessages: number,
): { messages: Message[]; freedTokens: number } {
  const end = messages.length - keptMessages;
  let freedChars = 0;
  const cleared = messages.map((message, index): Message => {
    if (index >= end || message.role !== "tool" || !canClear(message.result)) return message;
    freedChars += message.result.output.length - CLEARED_NOTE.length;
    return { ...message, result: { ...message.result, output: CLEARED_NOTE } };
  });
  return { messages: cleared, freedTokens: Math.floor(freedChars / CHARS_PER_TOKEN) };
}
