// The MCP tool server. Runs inside the sandbox, one process per connection, and
// talks over standard input and output.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "../src/tools";
import { stopLeftovers } from "./leftovers";
import { CANCEL_RUNNING } from "./protocol";
import { createTools } from "./tools";

// The benchmark in eval/ uses other folders.
const tools = createTools(process.argv[2] ?? "/work");
let running = new AbortController();

const server = new Server(
  { name: "terminal-agent-sandbox", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  })) as ListToolsResult["tools"],
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const { ok, output } = await call(params.name, params.arguments ?? {});
  return { content: [{ type: "text", text: output }], isError: !ok };
});

async function call(name: string, input: unknown): Promise<ToolResult> {
  if (name === CANCEL_RUNNING) {
    running.abort();
    running = new AbortController();
    return { ok: true, output: "" };
  }
  const tool = tools.find((tool) => tool.name === name);
  if (!tool) return { ok: false, output: `There is no tool named ${name}.` };
  try {
    return await tool.run(input, running.signal);
  } finally {
    stopLeftovers();
  }
}

// The agent has disconnected or crashed. Stop its commands, so none keeps changing
// files while a new connection is working.
process.stdin.on("end", () => {
  running.abort();
  stopLeftovers();
  process.exit(0);
});

// An earlier server may have been killed before it could do this.
stopLeftovers();
await server.connect(new StdioServerTransport());
