
export type ToolDefinition = {
    name: string;
    description: string;
    inputSchema: object;
}

export type InterruptedPolicy = "rerun" | "report_unknown";

export type InterruptedPolicies = Record<string, InterruptedPolicy>;

export type Tool<Input> = ToolDefinition & {
  run(input: Input, signal: AbortSignal): Promise<ToolResult>;
};

export type ToolCall = {
    id:string;
    name: string;
    input: unknown;
};

export type ToolResult = { ok: boolean; output: string };