import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { INFERWAY_QWEN } from "../src/openai-model";
import { AGENTS, type AgentName, type AgentRun, type AgentRunner } from "./agents";
import { findTaskProblem, grade } from "./grade";
import { miniSweAgent } from "./mini-swe-agent";
import { loadResults, type Result, saveResult } from "./results";
import { SETTINGS } from "./settings";
import { pullImage, readPatch, removeAllContainers, removeImage, startTaskContainer } from "./task-container";
import { loadTask, loadTaskOrder, REPOS, type Repo, type Task } from "./tasks";
import { terminalAgent } from "./terminal-agent";

// Runs the benchmark, from the folder with .env:
//   bun eval/run.ts [--tasks-per-repo <number>]
// It can be stopped and started again. Runs that are already in results.jsonl are skipped.

const RUNNERS: Record<AgentName, AgentRunner> = {
  "terminal-agent": terminalAgent,
  "mini-swe-agent": miniSweAgent,
};

/** Each run's patch, grading log and agent logs. */
const RUNS_FOLDER = join(import.meta.dir, ".runs");

/** Then something is probably down, and more tries would only waste time. */
const MAX_ERRORS_IN_A_ROW = 3;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { "tasks-per-repo": { type: "string", default: String(SETTINGS.tasksPerRepo) } },
  });
  const tasksPerRepo = Number(values["tasks-per-repo"]);
  if (!Number.isInteger(tasksPerRepo) || tasksPerRepo < 1) throw new Error("Give a valid number of tasks.");
  const apiKey = process.env.API_KEY;
  if (!apiKey) throw new Error("API_KEY is not set. Add it to .env in the folder you run this from.");

  const order = await loadTaskOrder();
  let errorsInARow = 0;
  for (const repo of REPOS) {
    let slots = 0;
    for (const id of order[repo]) {
      if (slots === tasksPerRepo) break;
      for await (const result of runTask(repo, id, apiKey)) {
        await saveResult(result);
        console.log(describe(result));
        // A task keeps its place after an error. Only a broken one is replaced.
        if (result.type === "run_error") errorsInARow++;
        else errorsInARow = 0;
        if (errorsInARow === MAX_ERRORS_IN_A_ROW) {
          throw new Error(`Stopped after ${MAX_ERRORS_IN_A_ROW} errors in a row. Start again to continue.`);
        }
      }
      const rejected = (await loadResults()).some((r) => r.type === "task_rejected" && r.taskId === id);
      if (!rejected) slots++;
    }
  }
}

/** Does whatever is still missing for a task. */
async function* runTask(repo: Repo, id: string, apiKey: string): AsyncGenerator<Result> {
  const earlier = (await loadResults()).filter(({ taskId }) => taskId === id);
  if (earlier.some(({ type }) => type === "task_rejected")) return;
  const missing = AGENTS.filter((agent) => !earlier.some((r) => r.type === "run" && r.agent === agent));
  if (missing.length === 0) return;

  console.log(`\n${id}`);
  const task = await loadTask(repo, id);
  await pullImage(task);
  try {
    // Before either agent sees the task, so its result can't influence the choice.
    if (earlier.length === 0) {
      const reason = await findTaskProblem(task);
      if (reason) {
        yield { type: "task_rejected", taskId: id, repo, reason };
        return;
      }
    }
    for (const agent of missing) yield await runAndGrade(agent, task, apiKey);
  } finally {
    await removeImage(task);
  }
}

async function runAndGrade(agent: AgentName, task: Task, apiKey: string): Promise<Result> {
  const about = { taskId: task.id, repo: task.repo, agent };
  try {
    const logFolder = join(RUNS_FOLDER, task.id, agent);
    // Left over from a run that ended with an error.
    await rm(logFolder, { recursive: true, force: true });
    await mkdir(logFolder, { recursive: true });

    const { patch, ...run } = await runAgent(RUNNERS[agent], task, apiKey, logFolder);
    await Bun.write(join(logFolder, "changes.patch"), patch);
    // Also after a limit was reached, because the work may already be right.
    const { passed, log } = await grade(task, patch);
    await Bun.write(join(logFolder, "grading.log"), log);
    return { type: "run", ...about, passed, costUsd: costUsd(run), ...run };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { type: "run_error", ...about, error: message };
  }
}

async function runAgent(
  runner: AgentRunner,
  task: Task,
  apiKey: string,
  logFolder: string,
): Promise<AgentRun & { patch: string; seconds: number }> {
  const container = await startTaskContainer(task, await runner.mounts());
  try {
    const started = performance.now();
    const run = await runner.run({ task, container, settings: SETTINGS, model: INFERWAY_QWEN, apiKey, logFolder });
    const seconds = Math.round((performance.now() - started) / 1000);
    return { ...run, seconds, patch: await readPatch(container) };
  } finally {
    await container.remove();
  }
}

/** From the tokens, with the same prices for both agents. */
export function costUsd(
  run: Pick<AgentRun, "inputTokens" | "cachedInputTokens" | "outputTokens">,
): number {
  const price = INFERWAY_QWEN.usdPerMillionTokens;
  return (
    ((run.inputTokens - run.cachedInputTokens) * price.input +
      run.cachedInputTokens * price.cachedInput +
      run.outputTokens * price.output) /
    1_000_000
  );
}

function describe(result: Result): string {
  switch (result.type) {
    case "run":
      return (
        `  ${result.agent}: ${result.passed ? "passed" : "failed"} (${result.ending}), ${result.turns} turns, ` +
        `$${result.costUsd.toFixed(4)}, ${(result.seconds / 60).toFixed(1)} min`
      );
    case "run_error":
      return `  ${result.agent}: not counted, because of an error: ${result.error}`;
    case "task_rejected":
      return `  Replaced by the next task: ${result.reason}`;
  }
}

if (import.meta.main) {
  process.on("SIGINT", async () => {
    console.log("\nStopping. Start again to continue.");
    await removeAllContainers().catch(() => {});
    process.exit(130);
  });
  await main();
  // The agents' connections can keep the program open.
  process.exit(0);
}
