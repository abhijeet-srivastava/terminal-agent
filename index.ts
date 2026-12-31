import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { Agent, DEFAULT_LIMITS, interruptedPolicies } from "./src/agent";
import { createHooks } from "./src/default-hooks";
import { DockerSandboxProvider } from "./src/docker-sandbox";
import { INFERWAY_QWEN, OpenAIModel } from "./src/openai-model";
import { type Output, PlainOutput, printable } from "./src/plain-output";
import { canConfirm, type Problem, preparePullRequest, publishPullRequest } from "./src/pull-request";
import { type RestoredSession, restoreSession } from "./src/restore";
import { callText, resumeSummary, sessionListEntry } from "./src/resume-summary";
import { lockSession } from "./src/session-lock";
import type { SavedState } from "./src/state";
import { listSessionIds, loadSession, openSessionStorage } from "./src/storage";
import { langfuseConfig, sendSessionTraces } from "./src/trace-export";
import { systemPrompt } from "./src/system-prompt";
import { InkOutput } from "./src/ui/ink-output";

const USAGE = `Usage: bun index.ts [options] "<task>"
       bun index.ts [options] --resume [session-id]
       bun index.ts [--repo <folder>] --pr <session-id>
       bun index.ts [--repo <folder>] --trace <session-id>

  --repo <folder>    The git repo to work on (default: the current folder)
  --max-cost <usd>   Stop when the session has cost this much, including the cost
                     before a resume (default: ${DEFAULT_LIMITS.maxCostUsd})
  --plain            Print plain text instead of the interactive screen. Pipes and CI
                     always get plain text
  --resume           Continue a session. Without an ID, list the ones you can resume
  --pr               Push a session's branch and open a pull request on GitHub
  --trace            Send a session's traces to Langfuse, if they were not sent yet`;

const EXIT_CODES = { completed: 0, failed: 1, cancelled: 130 };

const plainOutput = new PlainOutput((text) => process.stdout.write(text));
/** Ink while a session runs in a terminal, and plain text the rest of the time. */
let output: Output = plainOutput;

let exitCode = 1;
try {
  exitCode = await main();
} catch (error) {
  await closeSessionOutput();
  output.line(`Error: ${error instanceof Error ? error.message : String(error)}`);
}
await closeSessionOutput();
process.exit(exitCode);

async function closeSessionOutput(): Promise<void> {
  const open = output;
  output = plainOutput;
  await open.close();
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      repo: { type: "string", default: "." },
      resume: { type: "boolean", default: false },
      pr: { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
      plain: { type: "boolean", default: false },
      "max-cost": { type: "string", default: String(DEFAULT_LIMITS.maxCostUsd) },
    },
  });
  const task = positionals.join(" ").trim();
  const maxCostUsd = Number(values["max-cost"]);
  if (!(maxCostUsd > 0)) throw new Error(`Give a valid cost.\n\n${USAGE}`);
  if (values.trace) {
    if (values.resume || values.pr || positionals.length !== 1) {
      throw new Error(`Give only a session ID with --trace.\n\n${USAGE}`);
    }
    return sendTracesLater(await findRepo(values.repo), task);
  }
  if (values.pr) {
    if (values.resume || positionals.length !== 1) {
      throw new Error(`Give only a session ID with --pr.\n\n${USAGE}`);
    }
    await openPullRequest(await findRepo(values.repo), task);
    return 0;
  }
  if (values.resume ? positionals.length > 1 : task === "") {
    const problem = values.resume ? "Give only a session ID with --resume." : "Give a task.";
    throw new Error(`${problem}\n\n${USAGE}`);
  }
  if (values.resume && task === "") return listSessions(await findRepo(values.repo));

  const apiKey = process.env.API_KEY;
  if (!apiKey) throw new Error("API_KEY is not set. Add it to .env in the folder you run this from.");

  const repo = await findRepo(values.repo);
  // Before Ctrl-C is handled below, so that it simply quits while a question is open.
  const resumed = values.resume ? await prepareResume(repo, task, maxCostUsd) : null;
  const sessionId = resumed ? task : newSessionId();

  // Ctrl-C: the first press stops cleanly, the second kills the sandbox, and the
  // third quits even if something is stuck.
  let agent: Agent | undefined;
  let presses = 0;
  let cancelling: Promise<void> | undefined;
  const onCtrlC = () => {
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
  };
  // For plain output, and for a signal sent by another program. Ink calls onCtrlC itself.
  process.on("SIGINT", onCtrlC);

  const limits = { ...DEFAULT_LIMITS, maxCostUsd };
  if (!values.plain && process.stdout.isTTY && !process.env.CI) {
    const saved = resumed?.session;
    output = new InkOutput(
      limits,
      onCtrlC,
      saved && { plan: saved.plan, contextTokens: saved.contextTokens, costUsd: saved.totalCostUsd },
    );
  }

  output.line(resumed ? "\nReconnecting to the sandbox." : `Session ${sessionId}\nStarting the sandbox.`);
  const sandboxProvider = new DockerSandboxProvider(repo, (message) => output.line(message));
  const sandbox = resumed
    ? await sandboxProvider.resume(resumed.state.sandboxId)
    : await sandboxProvider.bootstrap(sessionId);
  if (!sandbox) throw new Error("The session's sandbox no longer exists.");
  // A new sandbox holds no work yet, but a resumed one does, so that one is kept.
  const undoStart = () => (resumed ? sandbox.disconnect() : sandbox.kill());
  if (presses > 0) {
    await undoStart();
    return EXIT_CODES.cancelled;
  }

  const storage = await openSessionStorage(repo, sessionId).catch(async (error) => {
    await undoStart();
    throw error;
  });
  const unlock = resumed ? resumed.unlock : lockSession(repo, sessionId);
  agent = new Agent({
    sessionId,
    repo,
    model: new OpenAIModel(INFERWAY_QWEN, apiKey),
    sandbox,
    sandboxProvider,
    log: storage.log,
    state: storage.state,
    systemPrompt: systemPrompt(sandbox.info.baseCommit),
    limits,
    interruptedPolicies,
    hooks: createHooks(sandbox.info.worktreepath),
  });

  let outcome: keyof typeof EXIT_CODES = "failed";
  const events = resumed
    ? agent.resume(resumed.session, {
        lastCommit: resumed.state.lastCommit,
        runStoppedCalls: resumed.runStoppedCalls,
      })
    : agent.run(task);
  for await (const event of events) {
    output.show(event);
    if (event.type === "session_ended") outcome = event.outcome;
  }
  await storage.close();
  // Exiting now could interrupt the removal. And if the session ended just before the
  // second Ctrl-C, the agent ignored it, so the sandbox still has to be removed.
  await cancelling;
  if (presses > 1) await sandbox.kill().catch(() => {});
  // While still locked, so that --trace can't send the same run at the same time.
  await sendSessionTraces(repo, sessionId, (message) => output.line(message));
  unlock?.();
  await closeSessionOutput();

  const { id, branch, baseCommit } = sandbox.info;
  if (await branchExists(repo, branch)) {
    output.line(`Changes are on the branch ${branch}. To see them:`);
    output.line(`  git -C "${repo}" diff ${baseCommit.slice(0, 10)} ${branch}`);
  } else {
    output.line("No changes were made.");
  }
  // After success or a second Ctrl-C, the agent has already removed the sandbox.
  if (outcome === "failed" || (outcome === "cancelled" && presses < 2)) {
    output.line(`The sandbox was kept. To continue this session:`);
    output.line(`  bun index.ts --repo "${repo}" --resume ${sessionId}`);
    output.line(`To remove the sandbox instead: docker rm --force ${id.slice(0, 12)}`);
  }
  // The session is over, so from here Ctrl-C simply quits.
  process.removeAllListeners("SIGINT");
  if (outcome === "completed" && process.stdin.isTTY && (await branchExists(repo, branch))) {
    await offerPullRequest(repo, sessionId);
  }
  return EXIT_CODES[outcome];
}

/** Asks about a pull request. The session has succeeded, whatever happens here. */
async function offerPullRequest(repo: string, sessionId: string): Promise<void> {
  try {
    if (await openPullRequest(repo, sessionId)) return;
  } catch (error) {
    output.line(`No pull request was opened: ${error instanceof Error ? error.message : String(error)}`);
  }
  output.line(`To open one later: bun index.ts --repo "${repo}" --pr ${sessionId}`);
}

type PreparedResume = {
  session: RestoredSession;
  state: SavedState;
  runStoppedCalls: boolean;
  unlock: () => void;
};

/** Checks that a session can be resumed, and shows the user where it stands. */
async function prepareResume(
  repo: string,
  sessionId: string,
  maxCostUsd: number,
): Promise<PreparedResume> {
  if (!(await listSessionIds(repo)).includes(sessionId)) {
    throw new Error(`There is no session ${sessionId} in ${repo}. To list them, use --resume without an ID.`);
  }
  // Locked before reading, so no other process can still be adding to the files.
  const unlock = lockSession(repo, sessionId);
  if (!unlock) throw new Error(`Session ${sessionId} is still running.`);

  const { events, state } = await loadSession(repo, sessionId);
  const session = restoreSession(events);
  if (!session || !state) throw new Error(`Session ${sessionId} stopped before it saved anything to resume.`);
  if (!(await new DockerSandboxProvider(repo).existingIds()).has(state.sandboxId)) {
    throw new Error(`The sandbox of session ${sessionId} no longer exists, so it can't be resumed.`);
  }

  output.line(`Session ${sessionId}\n${resumeSummary(session)}`);
  if (!session.finished && session.totalCostUsd >= maxCostUsd) {
    throw new Error(
      `This session has already cost $${session.totalCostUsd.toFixed(4)}, and the limit is ` +
        `$${maxCostUsd}. To continue, give a higher --max-cost.`,
    );
  }
  return { session, state, unlock, runStoppedCalls: await askAboutStoppedCalls(session) };
}

/** After Ctrl-C, asks before running the calls it stopped. After a crash, they just run. */
async function askAboutStoppedCalls(session: RestoredSession): Promise<boolean> {
  const neverRan = session.pendingCalls.filter(({ started }) => !started);
  if (!session.stoppedByUser || neverRan.length === 0) return true;
  if (!process.stdin.isTTY) {
    throw new Error("You stopped this session before some tool calls ran. Resume it in a terminal to choose what to do with them.");
  }

  output.line("\nYou stopped the session before these tool calls ran:");
  for (const { call } of neverRan) output.line(`  > ${callText(call)}`);
  return confirm("Run them now? If not, the agent is told you declined.");
}

/** Asks a yes or no question. Anything but yes means no. */
async function confirm(question: string): Promise<boolean> {
  // Not in terminal mode, so that Ctrl-C still quits.
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    const answer = await terminal.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

/**
 * Shows what would be published, and publishes it only if the user agrees.
 * Returns whether the pull request is open.
 */
async function openPullRequest(repo: string, sessionId: string): Promise<boolean> {
  if (!(await listSessionIds(repo)).includes(sessionId)) {
    throw new Error(`There is no session ${sessionId} in ${repo}.`);
  }
  const unlock = lockSession(repo, sessionId);
  if (!unlock) throw new Error(`Session ${sessionId} is still running.`);
  try {
    const { events, state } = await loadSession(repo, sessionId);
    const session = restoreSession(events);
    if (!session || !state) throw new Error(`Session ${sessionId} stopped before it saved anything.`);

    if (session.lastEnd?.outcome !== "completed") {
      throw new Error(
        `Session ${sessionId} was not completed, so it can't have a pull request. ` +
          "Continue it with --resume first.",
      );
    }
    const pr = await preparePullRequest({ repo, session, state });
    if (!pr) {
      output.line("There are no changes to open a pull request for.");
      return false;
    }

    output.line(`\nPull request for ${pr.repoName}: ${pr.branch} -> ${pr.base}`);
    output.line(`Title: ${printable(pr.title)}\n\n${printable(pr.body)}\n`);
    for (const problem of pr.problems) output.line(`${problemText(problem)}\n`);
    if (!pr.problems.every(canConfirm)) throw new Error("Nothing was pushed because of the problems above.");
    if (!process.stdin.isTTY) throw new Error("Run this in a terminal, so you can confirm the pull request.");
    if (pr.problems.length > 0 && !(await confirm("Are these .github changes OK to publish?"))) return false;
    if (!(await confirm("Push the branch and open this pull request?"))) return false;

    const { url, created } = await publishPullRequest(repo, pr);
    output.line(`${created ? "Opened the pull request" : "The pull request is already open"}: ${url}`);
    return true;
  } finally {
    unlock();
  }
}

function problemText(problem: Problem): string {
  const list = (items: string[]) => items.map((item) => `  ${printable(item)}`).join("\n");
  switch (problem.type) {
    case "secrets":
      return `These commits add something that looks like a key:\n${list(problem.places)}\nIf they are not real keys, check them and push the branch yourself.`;
    case "github_folder":
      return `This changes .github, where workflows can use the repo's secrets:\n${list(problem.paths)}`;
    case "own_commits":
      return `These commits of yours are not on GitHub's default branch yet:\n${list(problem.commits)}\nGet them onto that branch first, then run --pr again.`;
  }
}

async function sendTracesLater(repo: string, sessionId: string): Promise<number> {
  const config = langfuseConfig(process.env);
  if ("missing" in config) throw new Error(`Add ${config.missing.join(" and ")} to .env first.`);
  if (!(await listSessionIds(repo)).includes(sessionId)) {
    throw new Error(`There is no session ${sessionId} in ${repo}.`);
  }
  const unlock = lockSession(repo, sessionId);
  if (!unlock) throw new Error(`Session ${sessionId} is still running.`);
  try {
    const { sent, failed } = await sendSessionTraces(repo, sessionId, (message) => output.line(message));
    output.line(`Traces sent: ${sent}.`);
    return failed ? 1 : 0;
  } finally {
    unlock();
  }
}

async function listSessions(repo: string): Promise<number> {
  const sandboxes = await new DockerSandboxProvider(repo).existingIds();
  const entries: string[] = [];
  for (const sessionId of await listSessionIds(repo)) {
    try {
      const { events, state } = await loadSession(repo, sessionId);
      const session = restoreSession(events);
      if (!session || !state || !sandboxes.has(state.sandboxId)) continue;
      const unlock = lockSession(repo, sessionId);
      if (!unlock) continue;
      unlock();
      entries.push(sessionListEntry(sessionId, session));
    } catch (error) {
      // One damaged session must not hide the others.
      output.line(`Skipped ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (entries.length === 0) {
    output.line("There are no sessions to resume in this repo.");
    return 0;
  }
  output.line(`Sessions you can resume:\n\n${entries.join("\n\n")}\n\nTo resume one:`);
  output.line(`  bun index.ts --repo "${repo}" --resume <session-id>`);
  return 0;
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
