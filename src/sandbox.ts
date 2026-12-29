import type { ToolCall, ToolDefinition, ToolResult } from "./tools";


export type SandboxInfo = {
    id: string;
    worktreepath: string;
}

export type TurnCommit = {
    commitHash: string;
}

export interface SandboxProvider {
    bootstrap(sessionId: string): Promise<Sandbox>;
    resume(sandboxId: string): Promise<Sandbox | null>;
}


export interface Sandbox {
  readonly info: SandboxInfo;

  toolDefinitions(): Promise<ToolDefinition[]>;

  runTool(call: {
    toolCall: ToolCall; signal: AbortSignal
  }): Promise<ToolResult>;

  commitTurn(): Promise<TurnCommit | null>;

  kill(): Promise<void>;
}