// Sends one small request to the real model and checks that tool calling works.
// Run with: bun scripts/check-model.ts
import { INFERWAY_QWEN, OpenAIModel } from "../src/openai-model";

const apiKey = process.env.API_KEY;
if (!apiKey) {
  console.error("API_KEY is not set. Add it to .env.");
  process.exit(1);
}

let calledTool = false;
const events = new OpenAIModel(INFERWAY_QWEN, apiKey).stream({
  system: "You are a coding agent. Use tools to look at files.",
  messages: [{ role: "user", content: "What is in README.md? Read it with the tool." }],
  tools: [
    {
      name: "read_file",
      description: "Read a file and return its contents.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ],
  signal: AbortSignal.timeout(120_000),
});
for await (const event of events) {
  console.log(event);
  if (event.type === "tool_call" && event.name === "read_file") calledTool = true;
}
console.log(calledTool ? "\nOK: the model called the tool." : "\nFAILED: no tool call.");
process.exit(calledTool ? 0 : 1);
