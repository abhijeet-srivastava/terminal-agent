
export type Tool<Input> = {
  name: string;
  description: string;                          // the model reads this
  inputSchema: object;                          // JSON Schema for the arguments
  onInterrupted: "rerun" | "report_unknown";
  run(input: Input, signal: AbortSignal): Promise<ToolResult>;
};

export type ToolCall = {
    id:string;
    name: string;
    input: unknown;
};

export type ToolResult = { ok: boolean; output: string };