import { join } from "node:path";
import { JsonlFile, readJsonl } from "../src/storage";
import type { AgentName, Ending } from "./agents";
import type { Repo } from "./tasks";

type AboutTask = { taskId: string; repo: Repo };

/** One line of results.jsonl. */
export type Result =
  | (AboutTask & {
      type: "run";
      agent: AgentName;
      passed: boolean;
      ending: Ending;
      turns: number;
      costUsd: number;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      seconds: number;
    })
  // Not the agent's fault. It is not counted, and the run is repeated next time.
  | (AboutTask & { type: "run_error"; agent: AgentName; error: string })
  // The task doesn't work on this machine, so the next one in line replaces it.
  | (AboutTask & { type: "task_rejected"; reason: string });

export type Run = Extract<Result, { type: "run" }>;

export const RESULTS_FILE = join(import.meta.dir, "results.jsonl");

export function loadResults(path = RESULTS_FILE): Promise<Result[]> {
  return readJsonl<Result>(path);
}

export async function saveResult(result: Result, path = RESULTS_FILE): Promise<void> {
  const file = await JsonlFile.open(path);
  try {
    await file.append({ ...result, time: new Date().toISOString() });
  } finally {
    await file.close();
  }
}
