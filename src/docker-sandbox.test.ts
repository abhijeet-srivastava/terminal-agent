import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { type DockerSandbox, DockerSandboxProvider } from "./docker-sandbox";

// Uses real containers. Skipped when Docker isn't running.
const dockerRuns = (await $`docker info`.quiet().nothrow()).exitCode === 0;

describe.skipIf(!dockerRuns)("DockerSandbox", () => {
  const prefix = `test-${crypto.randomUUID().slice(0, 8)}`;
  let folder: string;
  let count = 0;
  const started: DockerSandbox[] = [];

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "docker-sandbox-"));
    // Builds the image if needed, so the tests below don't each wait for it.
    await start();
  }, 300_000);
  afterAll(async () => {
    await Promise.all(started.map((sandbox) => sandbox.kill().catch(() => {})));
    await rm(folder, { recursive: true, force: true });
  }, 60_000);

  /** Every test gets its own repo and container, so they can run at the same time. */
  async function start() {
    const sessionId = `${prefix}-${++count}`;
    const repo = join(folder, sessionId);
    await $`git init --quiet ${repo}`;
    await Bun.write(join(repo, "a.txt"), "hello\n");
    await $`git add --all && git -c user.name=t -c user.email=t@t commit --quiet -m first`.cwd(repo);
    await Bun.write(join(repo, "a.txt"), "uncommitted\n");

    const notices: string[] = [];
    const provider = new DockerSandboxProvider(repo, (message) => notices.push(message));
    const sandbox = await provider.bootstrap(sessionId);
    started.push(sandbox);
    const call = (name: string, input: unknown, signal = new AbortController().signal) =>
      sandbox.runTool({ toolCall: { id: "call-1", name, input }, signal });
    const shell = (command: string) => call("run_shell", { command });
    const git = (...args: string[]) => $`git ${args}`.cwd(repo).text();
    return { sandbox, provider, notices, call, shell, git, branch: `agent/${sessionId}` };
  }

  const slow = 60_000;

  test.concurrent("lists the tools, and explains bad calls", async () => {
    const { sandbox, call } = await start();
    const names = (await sandbox.toolDefinitions()).map((tool) => tool.name);
    expect(names.sort()).toEqual(["edit_file", "git", "read_file", "ripgrep", "run_shell"]);
    expect((await call("nope", {})).output).toContain("no tool named nope");
    expect((await call("read_file", "not json")).ok).toBe(false);
  }, slow);

  test.concurrent("starts from the last commit and warns about newer changes", async () => {
    const { call, notices } = await start();
    expect((await call("read_file", { path: "a.txt" })).output).toContain("hello");
    expect(notices.join()).toContain("uncommitted changes are not included");
  }, slow);

  test.concurrent("searches and shows git changes", async () => {
    const { call } = await start();
    expect((await call("ripgrep", { pattern: "hel+o" })).output).toContain("a.txt:1:hello");
    expect(await call("ripgrep", { pattern: "absent" })).toEqual({ ok: true, output: "No matches." });
    expect((await call("ripgrep", { pattern: "(" })).ok).toBe(false);

    await call("edit_file", { path: "a.txt", old_text: "hello", new_text: "bye" });
    expect((await call("git", { operation: "status" })).output).toContain("M a.txt");
    expect((await call("git", { operation: "diff" })).output).toContain("+bye");
  }, slow);

  test.concurrent("has no network, no root and no secrets", async () => {
    const { shell } = await start();
    const { output } = await shell(
      "id -u; ls /sys/class/net; env; grep CapEff /proc/self/status; touch /opt/agent/server.js",
    );
    expect(output).toStartWith("1000\n");
    expect(output).not.toContain("eth0");
    expect(output).not.toContain("API_KEY");
    expect(output).toContain("CapEff:\t0000000000000000");
    expect(output).toContain("Permission denied");
    expect((await shell("exec 3<>/dev/tcp/1.1.1.1/443")).ok).toBe(false);
  }, slow);

  test.concurrent("copies commits to a branch and leaves the user's files alone", async () => {
    const { sandbox, call, git, branch } = await start();
    const { baseCommit } = sandbox.info;
    expect(await sandbox.commitTurn(null)).toEqual({ commitHash: baseCommit });
    expect(await sandbox.commitTurn(baseCommit)).toBeNull();

    await call("edit_file", { path: "a.txt", old_text: "hello", new_text: "one" });
    const first = await sandbox.commitTurn(baseCommit);
    await call("edit_file", { path: "a.txt", old_text: "one", new_text: "two" });
    const second = await sandbox.commitTurn(first?.commitHash ?? null);

    expect((await git("rev-parse", branch)).trim()).toBe(second?.commitHash ?? "");
    expect(await git("show", `${branch}:a.txt`)).toBe("two\n");
    expect(await git("status", "--short")).toBe(" M a.txt\n");
    // A retry after a lost reply returns the same commit.
    expect(await sandbox.commitTurn(first?.commitHash ?? null)).toEqual(second);
  }, slow);

  test.concurrent("refuses rewritten history", async () => {
    const { sandbox, shell, git, branch } = await start();
    await shell("echo one > b.txt");
    const first = await sandbox.commitTurn(null);
    await shell("echo two > b.txt && git commit --quiet --all --amend -m rewritten");

    await expect(sandbox.commitTurn(first?.commitHash ?? null)).rejects.toThrow();
    expect((await git("rev-parse", branch)).trim()).toBe(first?.commitHash ?? "");
  }, slow);

  test.concurrent("cancelling waits until the command has stopped", async () => {
    const { call, shell } = await start();
    const controller = new AbortController();
    const running = call("run_shell", { command: "sleep 45" }, controller.signal);
    await Bun.sleep(500);
    controller.abort();
    expect((await running).output).toContain("stopped by the user");
    // [p] keeps the search from finding its own command line.
    expect((await shell("grep -l 'slee[p].45' /proc/[0-9]*/cmdline")).output).not.toContain("/proc/");
  }, slow);

  test.concurrent("reconnects to the same files, and reports a removed sandbox", async () => {
    const { sandbox, provider, shell } = await start();
    await shell("echo kept > kept.txt");
    const running = shell("sleep 45");
    // Handled here so it doesn't count as unhandled before the check below.
    const lost = running.then(() => false, () => true);
    await sandbox.disconnect();
    expect(await lost).toBe(true);

    const again = await provider.resume(sandbox.info.id);
    if (!again) throw new Error("expected the sandbox to exist");
    expect(again.info).toEqual(sandbox.info);
    const result = await again.runTool({
      toolCall: { id: "call-2", name: "read_file", input: { path: "kept.txt" } },
      signal: new AbortController().signal,
    });
    expect(result.output).toContain("kept");

    await again.kill();
    expect(await provider.resume(sandbox.info.id)).toBeNull();
  }, slow);
});
