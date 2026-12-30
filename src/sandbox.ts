import type { ToolCall, ToolDefinition, ToolResult } from "./tools";


export type SandboxInfo = {
    id: string;
    worktreepath: string;
    /** The branch in your repo that receives the agent's commits. */
    branch: string;
    /** The commit the agent started from. */
    baseCommit: string;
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

  /**
   * Commits any changes and copies new commits to your repo, then returns HEAD, or null if HEAD is still lastCommit.
   * Comparing with lastCommit makes a retry safe: if the first try committed but
   * its reply was lost, the retry still returns that commit.
   */
  commitTurn(lastCommit: string | null): Promise<TurnCommit | null>;

  /** Bytes on disk that the sandbox added, including its copy of the repo and packages. */
  diskBytes(): Promise<number>;

  kill(): Promise<void>;
}