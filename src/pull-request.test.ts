import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { $ } from "bun";
import {
  canConfirm,
  preparePullRequest,
  publishPullRequest,
  pullRequestText,
  runCommand,
  type RunCommand,
} from "./pull-request";
import type { RestoredSession } from "./restore";
import type { SavedState } from "./state";

const KEY = `sk-${"a1B2".repeat(8)}`;
const session: RestoredSession = {
  task: "Fix the bug\nIt is in a.txt",
  messages: [
    { role: "user", content: "Fix the bug" },
    { role: "assistant", content: "Fixed it.", toolCalls: [] },
  ],
  plan: [
    { id: "1", text: "Find it", status: "done" },
    { id: "2", text: "Tidy up", status: "pending" },
  ],
  turnsDone: 3,
  contextTokens: 0,
  totalInputTokens: 0,
  totalOutputTokens: 0,
  totalCostUsd: 0.0123,
  lastEnd: { type: "session_ended", outcome: "completed" },
  finished: true,
  needsCutOffNotice: false,
  pendingCalls: [],
  stoppedByUser: false,
};

describe("pullRequestText", () => {
  test("has the task, result, plan, files and cost", () => {
    const { title, body } = pullRequestText(session, " a.txt | 1 +");
    expect(title).toBe("Fix the bug");
    expect(body).toContain("## Task\n\nFix the bug\nIt is in a.txt");
    expect(body).toContain("## Result\n\nFixed it.");
    expect(body).toContain("- [x] Find it\n- [ ] Tidy up");
    expect(body).toContain("a.txt | 1 +");
    expect(body).toContain("3 turns for $0.0123");
  });

  test("shortens a long title and a long answer", () => {
    const { title, body } = pullRequestText(
      {
        ...session,
        task: "x".repeat(200),
        messages: [{ role: "assistant", content: "y".repeat(100_000), toolCalls: [] }],
      },
      "",
    );
    expect(title).toHaveLength(70);
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("[shortened]");
  });

  test("hides keys, and can't notify people or close issues", () => {
    const { title, body } = pullRequestText(
      {
        ...session,
        task: `Ask @someone about ${KEY}`,
        messages: [
          {
            role: "assistant",
            content: "Closes #12, fixes: o/r#3 and resolved https://github.com/o/r/issues/4. Fixed 2 bugs.",
            toolCalls: [],
          },
        ],
      },
      "",
    );
    expect(title + body).not.toContain(KEY);
    expect(title + body).not.toMatch(/@someone/);
    expect(body).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\s+\S*(#|issues\/)\d/i);
    expect(body).toContain("Fixed 2 bugs.");
  });
});

describe("with a repo", () => {
  let folder: string;
  let repo: string;
  let state: SavedState;
  let openPrs: { url: string }[];
  let ghCalls: { command: string[]; stdin?: string }[];
  let createFails: boolean;

  /** Real git against a local origin. Only gh is replaced. */
  const run: RunCommand = async (command, options) => {
    if (command[0] !== "gh") return runCommand(command, options);
    ghCalls.push({ command, ...options });
    if (command[1] === "repo") {
      return JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" } });
    }
    if (command[2] === "list") return JSON.stringify(openPrs);
    if (createFails) throw new Error("gh failed: offline");
    openPrs.push({ url: "https://github.com/o/r/pull/1" });
    return "https://github.com/o/r/pull/1\n";
  };
  const git = (...args: string[]) => $`git -c user.name=t -c user.email=t@t ${args}`.cwd(repo).quiet().text();
  /** Commits on the current branch. A null content deletes the file. */
  async function commit(path: string, content: string | null, message = "change") {
    const file = join(repo, path);
    if (content === null) await rm(file);
    else {
      await mkdir(dirname(file), { recursive: true });
      await Bun.write(file, content);
    }
    await git("add", "--all");
    await git("commit", "--quiet", "-m", message);
  }
  /** Commits as the agent would: on its branch, with main checked out again after. */
  async function onAgentBranch(work: () => Promise<void>) {
    state.baseCommit = (await git("rev-parse", "main")).trim();
    await git("checkout", "--quiet", "-B", state.branch, "main");
    await work();
    await git("checkout", "--quiet", "main");
  }
  const prepare = () => preparePullRequest({ repo, session, state }, run);
  const problems = async () => (await prepare())?.problems;
  const pushed = async () => (await git("ls-remote", "origin", `refs/heads/${state.branch}`)).split("\t")[0];

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "agent-pr-"));
    repo = join(folder, "repo");
    openPrs = [];
    ghCalls = [];
    createFails = false;
    state = {
      turn: 1,
      totalCostUsd: 0,
      plan: [],
      sandboxId: "s",
      branch: "agent/session-1",
      lastCommit: null,
    };
    await $`git init --quiet --bare -b main ${join(folder, "origin")}`;
    await $`git init --quiet -b main ${repo}`;
    await git("remote", "add", "origin", join(folder, "origin"));
    await commit("a.txt", "hello\n");
    await git("push", "--quiet", "origin", "main");
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  test("no branch or no changes means no pull request", async () => {
    expect(await prepare()).toBeNull();
    await onAgentBranch(async () => {});
    expect(await prepare()).toBeNull();
  });

  test("preparing publishes nothing, and publishing pushes only the agent's branch", async () => {
    await onAgentBranch(() => commit("a.txt", "fixed\n"));
    const pr = (await prepare())!;
    expect(pr).toMatchObject({ repoName: "o/r", base: "main", title: "Fix the bug", problems: [] });
    expect(pr.files).toContain("a.txt");
    expect(await pushed()).toBe("");

    expect(await publishPullRequest(repo, pr, run)).toEqual({
      url: "https://github.com/o/r/pull/1",
      created: true,
    });
    expect(await pushed()).toBe(pr.commit);
    expect((await git("ls-remote", "--heads", "origin")).trim().split("\n")).toHaveLength(2);
    const create = ghCalls.at(-1)!;
    expect(create.command).toContain("--base=main");
    expect(create.command).toContain("--head=agent/session-1");
    expect(create.stdin).toBe(pr.body);
  });

  test("running again finds the open pull request", async () => {
    await onAgentBranch(() => commit("a.txt", "fixed\n"));
    await publishPullRequest(repo, (await prepare())!, run);
    expect((await publishPullRequest(repo, (await prepare())!, run)).created).toBe(false);
    expect(openPrs).toHaveLength(1);
  });

  test("a failure after the push can be repeated", async () => {
    await onAgentBranch(() => commit("a.txt", "fixed\n"));
    createFails = true;
    await expect(publishPullRequest(repo, (await prepare())!, run)).rejects.toThrow("offline");
    expect(await pushed()).not.toBe("");
    createFails = false;
    expect((await publishPullRequest(repo, (await prepare())!, run)).created).toBe(true);
  });

  test("someone else's commits on the pushed branch are never overwritten", async () => {
    await onAgentBranch(() => commit("a.txt", "fixed\n"));
    await publishPullRequest(repo, (await prepare())!, run);
    const theirs = await pushed();
    await onAgentBranch(() => commit("a.txt", "different\n"));
    await expect(publishPullRequest(repo, (await prepare())!, run)).rejects.toThrow("git failed");
    expect(await pushed()).toBe(theirs);
  });

  test("finds a key that was added and removed again, without repeating it", async () => {
    await onAgentBranch(async () => {
      await commit("dir/key.txt", `key = ${KEY}\n`);
      await commit("dir/key.txt", null);
      await commit("a.txt", "fixed\n");
    });
    const found = await problems();
    expect(found).toEqual([{ type: "secrets", places: [expect.stringMatching(/^[0-9a-f]+: dir\/key\.txt$/)] }]);
    expect(found!.some(canConfirm)).toBe(false);
  });

  test("finds keys in commit messages, binary files and odd file names", async () => {
    await onAgentBranch(async () => {
      await commit("a.txt", "fixed\n", `Use ${KEY}`);
      await commit("b.bin", `\0\0 ${KEY} \0\n`);
      await commit("ü name.txt", `${KEY}\n`);
    });
    const [found] = (await problems())!;
    expect(found?.type === "secrets" && found.places).toHaveLength(3);
  });

  test("removing a key that is already public is fine", async () => {
    await commit("old.txt", `${KEY}\n`);
    await git("push", "--quiet", "origin", "main");
    await onAgentBranch(() => commit("old.txt", null));
    expect(await problems()).toEqual([]);
  });

  test("reports .github changes, even if undone later, and lets the user confirm", async () => {
    await onAgentBranch(async () => {
      await commit(".github/workflows/ci.yml", "on: push\n");
      await commit(".github/workflows/ci.yml", null);
      await commit("a.txt", "fixed\n");
    });
    const found = await problems();
    expect(found).toEqual([{ type: "github_folder", paths: [".github/workflows/ci.yml"] }]);
    expect(found!.every(canConfirm)).toBe(true);
  });

  test("reports the user's unpushed commits, also for sessions without a saved start", async () => {
    await commit("mine.txt", "mine\n", "My own work");
    await onAgentBranch(() => commit("a.txt", "fixed\n"));
    const expected = [{ type: "own_commits" as const, commits: [expect.stringContaining("My own work")] }];
    expect(await problems()).toEqual(expected);
    delete state.baseCommit;
    expect(await problems()).toEqual(expected);

    await git("push", "--quiet", "origin", "main");
    expect(await problems()).toEqual([]);
  });
});
