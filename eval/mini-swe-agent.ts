import { join } from "node:path";
import { readJsonl } from "../src/storage";
import type { AgentRun, AgentRunner, Ending, RunInput } from "./agents";
import { CACHE, download, GITHUB_REPO, VERSION } from "./tasks";

export const MINI_SWE_AGENT_VERSION = "3.1.0";
/** Also fixes the versions of its dependencies. */
const PACKAGES_UNTIL = "2026-12-30";

type Usage = Pick<AgentRun, "inputTokens" | "cachedInputTokens" | "outputTokens">;
type Trajectory = {
  info: { exit_status: string; model_stats: { api_calls: number } };
  messages: { content?: unknown }[];
};

/** Runs the baseline with the prompt that the SWE-bench Pro authors use for it. */
export const miniSweAgent: AgentRunner = {
  mounts: async () => ({}),

  async run({ task, container, settings, model, apiKey, logFolder }: RunInput): Promise<AgentRun> {
    const [python, configFile] = await Promise.all([installAgent(), downloadConfig()]);
    const input = join(logFolder, "input.json");
    const trajectoryFile = join(logFolder, "trajectory.json");
    const usageFile = join(logFolder, "usage.jsonl");
    await Bun.write(
      input,
      JSON.stringify({
        configFile,
        trajectoryFile,
        usageFile,
        instruction: task.instruction,
        containerId: container.id,
        folder: container.folder,
        maxTurns: settings.maxTurns,
        maxCostUsd: settings.maxCostUsd,
        model,
      }),
    );

    const child = Bun.spawn([python, join(import.meta.dir, "mini_swe_agent.py"), input], {
      cwd: logFolder,
      // Only what it needs, so that it never sees the other keys in .env.
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OPENAI_API_KEY: apiKey,
        MSWEA_SILENT_STARTUP: "1",
      },
      stdin: "ignore",
      stdout: Bun.file(join(logFolder, "output.log")),
      stderr: Bun.file(join(logFolder, "errors.log")),
    });
    let timeUp = false;
    const timer = setTimeout(() => {
      timeUp = true;
      child.kill("SIGKILL");
    }, settings.maxMinutes * 60_000);
    const exitCode = await child.exited;
    clearTimeout(timer);

    const file = Bun.file(trajectoryFile);
    // Missing if it stopped before its first turn was over.
    const trajectory = (await file.exists()) ? ((await file.json()) as Trajectory) : null;
    const turns = trajectory?.info.model_stats.api_calls ?? 0;
    if (!timeUp && (exitCode !== 0 || !trajectory)) {
      if (trajectory?.info.exit_status !== "ContextWindowExceededError") {
        const errors = await Bun.file(join(logFolder, "errors.log")).text();
        throw new Error(`mini-swe-agent stopped with an error: ${errors.trim().slice(-1_000)}`);
      }
    }
    const status = trajectory?.info.exit_status ?? "";
    const ending = timeUp ? "time_limit" : endingOf(status, turns >= settings.maxTurns);
    return { ending, turns, ...addUp(await readJsonl<Usage>(usageFile)) };
  },
};

function endingOf(exitStatus: string, noTurnsLeft: boolean): Ending {
  switch (exitStatus) {
    case "Submitted":
      return "finished";
    case "LimitsExceeded":
      return noTurnsLeft ? "turn_limit" : "cost_limit";
    case "ContextWindowExceededError":
      return "context_limit";
    default:
      // For example RepeatedFormatError: three replies in a row without a tool call.
      return "error";
  }
}

function addUp(calls: Usage[]): Usage {
  const total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  for (const call of calls) {
    total.inputTokens += call.inputTokens;
    total.cachedInputTokens += call.cachedInputTokens;
    total.outputTokens += call.outputTokens;
  }
  return total;
}

/** Returns the path of a Python that has the agent installed. */
async function installAgent(): Promise<string> {
  const folder = join(CACHE, `mini-swe-agent-${MINI_SWE_AGENT_VERSION}`);
  const python = join(folder, "bin", "python");
  // Written last, so an interrupted installation is done again.
  const done = Bun.file(join(folder, "installed"));
  if (!(await done.exists())) {
    await Bun.$`uv venv --quiet --clear --python 3.12 ${folder}`.quiet();
    await Bun.$`uv pip install --quiet --python ${python} --exclude-newer ${PACKAGES_UNTIL} mini-swe-agent==${MINI_SWE_AGENT_VERSION}`.quiet();
    await Bun.write(done, "");
  }
  return python;
}

async function downloadConfig(): Promise<string> {
  const path = join(CACHE, VERSION, "mini_toolcall.yaml");
  if (!(await Bun.file(path).exists())) {
    const url = `https://raw.githubusercontent.com/${GITHUB_REPO}/${VERSION}/v2/tooling/configs/mini_toolcall.yaml`;
    await Bun.write(path, await (await download(url)).bytes());
  }
  return path;
}
