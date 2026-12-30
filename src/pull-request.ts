import { hideSecrets } from "./default-hooks";
import { PLAN_MARKS } from "./plain-output";
import type { RestoredSession } from "./restore";
import type { SavedState } from "./state";

// Runs on my machine, never in the sandbox, with the user's own git and gh logins.
// The branch and all text from the model are untrusted.

/** Runs a program and returns its output. Tests replace it to stand in for GitHub. */
export type RunCommand = (command: string[], options?: { stdin?: string }) => Promise<string>;

export type Problem =
  /** Known key formats added by a commit, even if a later commit removed them. */
  | { type: "secrets"; places: string[] }
  /** Changes to .github, where a workflow can use the repo's secrets. */
  | { type: "github_folder"; paths: string[] }
  /** The user's own commits, which would become part of the pull request. */
  | { type: "own_commits"; commits: string[] };

/**
 * Whether the user may continue despite a problem. One wrong yes would publish a real
 * key, and the user's own commits don't belong in the agent's pull request.
 */
export function canConfirm(problem: Problem): boolean {
  return problem.type === "github_folder";
}

export type PullRequest = {
  /** The GitHub repo, as owner/name. */
  repoName: string;
  branch: string;
  base: string;
  /** The commit that was checked. Exactly this one is pushed. */
  commit: string;
  title: string;
  body: string;
  /** The changed files, as shown by git diff --stat. */
  files: string;
  problems: Problem[];
};

/** Collects and checks everything without publishing. Returns null if nothing changed. */
export async function preparePullRequest(
  { repo, session, state }: { repo: string; session: RestoredSession; state: SavedState },
  run: RunCommand = runCommand,
): Promise<PullRequest | null> {
  const git = (...args: string[]) => run(["git", "-C", repo, ...args]);
  const { branch } = state;
  const branchRef = `refs/heads/${branch}`;
  if ((await git("for-each-ref", "--format=%(refname)", branchRef)).trim() === "") return null;
  const commit = (await git("rev-parse", "--verify", `${branchRef}^{commit}`)).trim();

  const originUrl = (await git("remote", "get-url", "origin")).trim();
  const info = JSON.parse(
    await run(["gh", "repo", "view", originUrl, "--json", "nameWithOwner,defaultBranchRef"]),
  ) as { nameWithOwner: string; defaultBranchRef: { name: string } };
  const base = info.defaultBranchRef.name;
  const baseRef = `refs/remotes/origin/${base}`;
  await git("fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${base}:${baseRef}`);

  const range = `${baseRef}..${commit}`;
  const files = (await git("diff", "--no-ext-diff", "--stat=100", `${baseRef}...${commit}`)).trimEnd();
  if (files === "") return null;

  // Sessions from before baseCommit was saved: the agent's branch left the user's there.
  const start = state.baseCommit ?? (await git("merge-base", "HEAD", commit)).trim();
  const problems: Problem[] = [];
  const places = findSecrets(
    await git(
      "log",
      "--patch",
      "--text",
      "-m",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--format=%x00%h%n%B",
      range,
    ),
  );
  if (places.length > 0) problems.push({ type: "secrets", places });

  const paths = splitNul(
    await git("log", "--name-only", "-z", "-m", "--no-renames", "--format=", range, "--", ".github"),
  );
  if (paths.length > 0) problems.push({ type: "github_folder", paths: [...new Set(paths)] });

  const commits = (await git("log", "--format=%h %s", `${baseRef}..${start}`)).split("\n").filter(Boolean);
  if (commits.length > 0) problems.push({ type: "own_commits", commits });

  return {
    repoName: info.nameWithOwner,
    branch,
    base,
    commit,
    files,
    problems,
    ...pullRequestText(session, files),
  };
}

/** Pushes the branch and opens a pull request, or finds the one that is already open. */
export async function publishPullRequest(
  repo: string,
  pr: PullRequest,
  run: RunCommand = runCommand,
): Promise<{ url: string; created: boolean }> {
  // Without force, so commits that others added to the branch are never lost.
  await run([
    "git",
    "-C",
    repo,
    "push",
    "--quiet",
    "--no-follow-tags",
    "--recurse-submodules=no",
    "origin",
    `${pr.commit}:refs/heads/${pr.branch}`,
  ]);

  const open = JSON.parse(
    await run(["gh", "pr", "list", "--repo", pr.repoName, "--head", pr.branch, "--state", "open", "--json", "url"]),
  ) as { url: string }[];
  if (open[0]) return { url: open[0].url, created: false };

  const created = await run(
    [
      "gh",
      "pr",
      "create",
      `--repo=${pr.repoName}`,
      `--head=${pr.branch}`,
      `--base=${pr.base}`,
      `--title=${pr.title}`,
      "--body-file=-",
    ],
    { stdin: pr.body },
  );
  return { url: created.trim(), created: true };
}

const MAX_TITLE_CHARS = 70;
/** GitHub allows 65,536 characters in a description. */
const MAX_SECTION_CHARS = 12_000;

export function pullRequestText(
  session: RestoredSession,
  files: string,
): { title: string; body: string } {
  const firstLine = clean(session.task).trim().split("\n")[0]!.trim();
  const title =
    firstLine.length <= MAX_TITLE_CHARS ? firstLine : `${firstLine.slice(0, MAX_TITLE_CHARS - 3).trimEnd()}...`;

  const last = session.messages.at(-1);
  const answer = session.finished && last?.role === "assistant" ? last.content : "";
  const plan = session.plan.map(({ status, text }) => {
    const note = status === "in_progress" ? " (in progress)" : "";
    return `- ${status === "done" ? PLAN_MARKS.done : PLAN_MARKS.pending} ${text.replace(/\s+/g, " ")}${note}`;
  });

  const sections = [
    `## Task\n\n${section(session.task)}`,
    answer && `## Result\n\n${section(answer)}`,
    plan.length > 0 && `## Plan\n\n${section(plan.join("\n"))}`,
    `## Changed files\n\n~~~~text\n${section(files)}\n~~~~`,
    `Made by terminal-agent in ${session.turnsDone} turns for $${session.totalCostUsd.toFixed(4)}.`,
  ];
  return { title, body: sections.filter(Boolean).join("\n\n") };
}

function section(text: string): string {
  const cleaned = clean(text).replace(/^\n+/, "").trimEnd();
  return cleaned.length <= MAX_SECTION_CHARS ? cleaned : `${cleaned.slice(0, MAX_SECTION_CHARS)}\n[shortened]`;
}

/** Hides keys, and stops text from notifying people or closing issues. */
function clean(text: string): string {
  // An invisible character breaks the pattern GitHub looks for.
  return hideSecrets(text)
    .replace(/@(?=[A-Za-z0-9])/g, "@\u200b")
    .replace(/\b(clos|fix|resolv)(?=(?:e|es|ed)?:?\s+\S*(?:#|issues\/|gh-)\d)/gi, "$1\u200b");
}

/** Finds commits and files that add a known key format. Never returns the key itself. */
export function findSecrets(log: string): string[] {
  const places: string[] = [];
  for (const entry of splitNul(log)) {
    const [header = "", ...files] = entry.split(/^diff --git /m);
    const commit = header.split("\n")[0]!;
    if (hasSecret(header)) places.push(`${commit}: the commit message`);
    for (const file of files) {
      const lines = file.split("\n");
      const firstHunk = lines.findIndex((line) => line.startsWith("@@"));
      const added = lines.slice(firstHunk + 1).filter((line) => line.startsWith("+"));
      if (firstHunk === -1 || !hasSecret(added.map((line) => line.slice(1)).join("\n"))) continue;
      places.push(`${commit}: ${lines[0]!.replace(/^.* "?b\//, "").replace(/"$/, "")}`);
    }
  }
  return places;
}

function hasSecret(text: string): boolean {
  return hideSecrets(text) !== text;
}

function splitNul(text: string): string[] {
  return text.split("\0").map((part) => part.replace(/^\n/, "")).filter(Boolean);
}

export async function runCommand(command: string[], { stdin }: { stdin?: string } = {}): Promise<string> {
  const child = Bun.spawn(command, {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    // Fail instead of waiting for a password or an answer nobody can see.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`${command[0]} failed: ${hideSecrets(stderr.trim().slice(-1_000))}`);
  }
  return stdout;
}
