import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Agent, DEFAULT_LIMITS, interruptedPolicies } from "../src/agent";
import { createHooks } from "../src/default-hooks";
import { DetachedTransport } from "../src/detached-transport";
import { buildToolServer, DockerSandbox } from "../src/docker-sandbox";
import type { SavedEvent } from "../src/events";
import { OpenAIModel } from "../src/openai-model";
import type { TurnCommit } from "../src/sandbox";
import { loadSession, openSessionStorage } from "../src/storage";
import { systemPrompt } from "../src/system-prompt";
import type { AgentRun, AgentRunner, Ending, RunInput } from "./agents";
import { docker, type TaskContainer } from "./task-container";
import { CACHE, download } from "./tasks";

/** Sessions are saved with the normal ones, so --trace <session-id> works for them. */
const SESSIONS_ROOT = join(import.meta.dir, "..");

/** Runs our agent with its real loop, prompt, tools and hooks. */
export const terminalAgent: AgentRunner = {
  mounts: async () => ({ [await prepareToolServer()]: "/opt/agent" }),

  async run({ task, container, settings, model, apiKey, logFolder }: RunInput): Promise<AgentRun> {
    const time = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const sessionId = `bench-${time}-${crypto.randomUUID().slice(0, 4)}`;
    await Bun.write(join(logFolder, "session-id.txt"), `${sessionId}\n`);

    const sandbox = await connect(container);
    const storage = await openSessionStorage(SESSIONS_ROOT, sessionId);
    const agent = new Agent({
      sessionId,
      repo: SESSIONS_ROOT,
      model: new OpenAIModel(model, apiKey),
      sandbox,
      sandboxProvider: {
        bootstrap: () => Promise.reject(new Error("The benchmark starts its own containers")),
        resume: () => connect(container),
      },
      log: storage.log,
      state: storage.state,
      systemPrompt: systemPrompt(sandbox.info.baseCommit),
      limits: { ...DEFAULT_LIMITS, maxTurns: settings.maxTurns, maxCostUsd: settings.maxCostUsd },
      interruptedPolicies,
      hooks: createHooks(container.folder),
    });

    let timeUp = false;
    const timer = setTimeout(() => {
      timeUp = true;
      void agent.cancel();
    }, settings.maxMinutes * 60_000);
    let ending: Ending = "error";
    try {
      for await (const event of agent.run(task.instruction)) {
        if (event.type !== "session_ended") continue;
        if (event.outcome === "completed") ending = "finished";
        else if (event.outcome === "failed") ending = endingOf(event.reason);
        else if (timeUp) ending = "time_limit";
      }
    } finally {
      clearTimeout(timer);
      await storage.close();
      await sandbox.disconnect().catch(() => {});
    }

    const { events } = await loadSession(SESSIONS_ROOT, sessionId);
    if (ending === "error") throwIfModelFailed(events);
    return { ending, ...countUsage(events) };
  },
};

function endingOf(reason: string): Ending {
  if (reason.startsWith("Turn limit reached")) return "turn_limit";
  if (reason.startsWith("Cost limit reached")) return "cost_limit";
  if (reason.startsWith("Context limit reached")) return "context_limit";
  return "error";
}

/** The model's API being down is not the agent's fault. */
function throwIfModelFailed(events: SavedEvent[]): void {
  const lastCall = events.findLast((event) => event.type === "model_call_ended");
  if (lastCall && !lastCall.ok) throw new Error(lastCall.error);
}

function countUsage(events: SavedEvent[]): Omit<AgentRun, "ending"> {
  const total = { turns: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  for (const event of events) {
    if (event.type === "turn_started") total.turns++;
    // Failed calls and summaries cost money too.
    if (event.type !== "model_call_ended" || !event.usage) continue;
    total.inputTokens += event.usage.inputTokens;
    total.cachedInputTokens += event.usage.cachedInputTokens ?? 0;
    total.outputTokens += event.usage.outputTokens;
  }
  return total;
}

async function connect({ id, folder, baseCommit }: TaskContainer): Promise<TaskSandbox> {
  const client = new Client({ name: "terminal-agent", version: "1.0.0" });
  // The task images have no Bun or ripgrep. The folder comes last in the PATH, so it
  // can't replace any of the image's own programs.
  const start = 'PATH="$PATH:/opt/agent" exec bun /opt/agent/server.js "$1"';
  await client.connect(
    new DetachedTransport([
      ...["docker", "exec", "--interactive", "--workdir=/opt/agent", id],
      ...["bash", "-c", start, "bash", folder],
    ]),
  );
  const info = { id, worktreepath: folder, branch: "benchmark", baseCommit };
  return new TaskSandbox(info, SESSIONS_ROOT, client, { seconds: 60, bytes: 100_000_000 });
}

/** The real sandbox, but its work stays in the container, where the benchmark reads it. */
class TaskSandbox extends DockerSandbox {
  override async commitTurn(lastCommit: string | null): Promise<TurnCommit | null> {
    const { id, worktreepath } = this.info;
    const script = `git add --all
      git diff --cached --quiet ||
        git -c core.hooksPath=/dev/null -c user.name=terminal-agent -c user.email=terminal-agent@localhost \
          commit --quiet --message "Agent changes"
      git rev-parse HEAD`;
    const head = (
      await docker(["exec", `--workdir=${worktreepath}`, id, "timeout", "60", "bash", "-euc", script])
    ).trim();
    return head === lastCommit ? null : { commitHash: head };
  }

  /** The agent calls this when it is done, but its work still has to be read. */
  override async kill(): Promise<void> {
    await this.disconnect();
  }
}

const BUN = {
  // The same version as in sandbox/Dockerfile. "baseline" also runs under emulation.
  url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64-baseline.zip",
  sha256: "dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463",
};
const RIPGREP = {
  url: "https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz",
  sha256: "4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e",
};

/** Makes a folder with the tool server and the programs it needs. */
async function prepareToolServer(): Promise<string> {
  const folder = join(CACHE, "tool-server");
  await mkdir(folder, { recursive: true });
  await addProgram(folder, "bun", BUN);
  await addProgram(folder, "rg", RIPGREP);
  await Bun.write(join(folder, "server.js"), await buildToolServer());
  return folder;
}

async function addProgram(folder: string, name: string, { url, sha256 }: typeof BUN): Promise<void> {
  const program = join(folder, name);
  if (await Bun.file(program).exists()) return;
  const bytes = await (await download(url)).bytes();
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`${url} is not the expected file`);
  }
  const unpacked = join(folder, `${name}-unpacked`);
  await mkdir(unpacked, { recursive: true });
  const archive = join(unpacked, "archive");
  await Bun.write(archive, bytes);
  // macOS tar also reads zip files.
  await Bun.$`tar -xf ${archive} -C ${unpacked} --strip-components=1`.quiet();
  await chmod(join(unpacked, name), 0o755);
  await rename(join(unpacked, name), program);
  await rm(unpacked, { recursive: true });
}
