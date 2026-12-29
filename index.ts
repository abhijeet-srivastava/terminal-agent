import { parseArgs } from "node:util";
import { Agent, DEFAULT_LIMITS, interruptedPolicies } from "./src/agent";
import { createHooks } from "./src/default-hooks";
import { DockerSandboxProvider } from "./src/docker-sandbox";
import { INFERWAY_QWEN, OpenAIModel } from "./src/openai-model";
import { PlainOutput } from "./src/plain-output";
import { openSessionStorage } from "./src/storage";
import { SYSTEM_PROMPT } from "./src/system-prompt";

const USAGE = `Usage: bun index.ts [options] "<task>"

  --repo <folder>    The git repo to work on (default: the current folder)
  --max-cost <usd>   Stop when the session has cost this much (default: ${DEFAULT_LIMITS.maxCostUsd})`;

const EXIT_CODES = { completed: 0, failed: 1, cancelled: 130 };

const output = new PlainOutput((text) => process.stdout.write(text));

try {
  process.exit(await main());
} catch (error) {
  output.line(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      repo: { type: "string", default: "." },
      "max-cost": { type: "string", default: String(DEFAULT_LIMITS.maxCostUsd) },
    },
  });
  const task = positionals.join(" ").trim();
  const maxCostUsd = Number(values["max-cost"]);
  if (task === "" || !(maxCostUsd > 0)) throw new Error(`Give a task and a valid cost.\n\n${USAGE}`);

  const apiKey = process.env.API_KEY;
  if (!apiKey) throw new Error("API_KEY is not set. Add it to .env in the folder you run this from.");

  const repo = await findRepo(values.repo);
  const sessionId = newSessionId();

  // Ctrl-C: the first press stops cleanly, the second kills the sandbox, and the
  // third quits even if something is stuck.
  let agent: Agent | undefined;
  let presses = 0;
  let cancelling: Promise<void> | undefined;
  process.on("SIGINT", () => {
    presses++;
    if (presses > (agent ? 2 : 1)) process.exit(EXIT_CODES.cancelled);
    if (!agent) {
      output.line("\nStopping when the setup is done. Press Ctrl-C again to quit now.");
      return;
    }
    output.line(
      presses === 1
        ? "\nStopping and saving the work. Press Ctrl-C again to kill the sandbox."
        : "\nKilling the sandbox.",
    );
    cancelling = agent.cancel().catch((error) => {
      output.line(`Could not kill the sandbox: ${error}`);
    });
  });

  output.line(`Session ${sessionId}\nStarting the sandbox.`);
  const sandboxProvider = new DockerSandboxProvider(repo, (message) => output.line(message));
  const sandbox = await sandboxProvider.bootstrap(sessionId);
  if (presses > 0) {
    await sandbox.kill();
    return EXIT_CODES.cancelled;
  }

  const storage = await openSessionStorage(repo, sessionId).catch(async (error) => {
    await sandbox.kill();
    throw error;
  });
  agent = new Agent({
    sessionId,
    repo,
    model: new OpenAIModel(INFERWAY_QWEN, apiKey),
    sandbox,
    sandboxProvider,
    log: storage.log,
    state: storage.state,
    systemPrompt: SYSTEM_PROMPT,
    limits: { ...DEFAULT_LIMITS, maxCostUsd },
    interruptedPolicies,
    hooks: createHooks(sandbox.info.worktreepath),
  });

  let outcome: keyof typeof EXIT_CODES = "failed";
  for await (const event of agent.run(task)) {
    output.show(event);
    if (event.type === "session_ended") outcome = event.outcome;
  }
  await storage.close();
  // Exiting now could interrupt the removal. And if the session ended just before the
  // second Ctrl-C, the agent ignored it, so the sandbox still has to be removed.
  await cancelling;
  if (presses > 1) await sandbox.kill().catch(() => {});

  const { id, branch, baseCommit } = sandbox.info;
  if (await branchExists(repo, branch)) {
    output.line(`Changes are on the branch ${branch}. To see them:`);
    output.line(`  git -C "${repo}" diff ${baseCommit.slice(0, 10)} ${branch}`);
  } else {
    output.line("No changes were made.");
  }
  // After success or a second Ctrl-C, the agent has already removed the sandbox.
  if (outcome === "failed" || (outcome === "cancelled" && presses < 2)) {
    output.line(`The sandbox was kept. To remove it: docker rm --force ${id.slice(0, 12)}`);
  }
  return EXIT_CODES[outcome];
}

async function findRepo(folder: string): Promise<string> {
  const result = await Bun.$`git -C ${folder} rev-parse --show-toplevel`.quiet().nothrow();
  if (result.exitCode !== 0) throw new Error(`${folder} is not inside a git repo.`);
  return result.text().trim();
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  return (await Bun.$`git -C ${repo} show-ref --verify --quiet ${ref}`.nothrow()).exitCode === 0;
}

/** For example 20261229-143005-3f9a: sorts by time, and is safe in file and branch names. */
function newSessionId(): string {
  const time = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${time}-${crypto.randomUUID().slice(0, 4)}`;
}
