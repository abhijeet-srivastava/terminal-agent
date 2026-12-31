import type { OpenAIModelConfig } from "../src/openai-model";
import type { Settings } from "./settings";
import type { TaskContainer } from "./task-container";
import type { Task } from "./tasks";

export const AGENTS = ["terminal-agent", "mini-swe-agent"] as const;
export type AgentName = (typeof AGENTS)[number];

/** Why an agent stopped. "error" is the agent's own fault, such as a bug in it. */
export type Ending = "finished" | "turn_limit" | "cost_limit" | "time_limit" | "context_limit" | "error";

export type AgentRun = {
  ending: Ending;
  turns: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export type RunInput = {
  task: Pick<Task, "id" | "instruction">;
  container: TaskContainer;
  settings: Pick<Settings, "maxTurns" | "maxCostUsd" | "maxMinutes">;
  /** The same model with the same options for both agents. */
  model: OpenAIModelConfig;
  apiKey: string;
  /** An existing folder on this machine for the agent's logs. */
  logFolder: string;
};

export type AgentRunner = {
  /** Read-only folders the agent needs in its container. */
  mounts(): Promise<Record<string, string>>;
  /**
   * Lets the agent work on the task until it stops or reaches a limit. Throws only for
   * problems that are not the agent's fault, such as Docker or the model's API being
   * down. Such a run is not counted and is repeated later.
   */
  run(input: RunInput): Promise<AgentRun>;
};
