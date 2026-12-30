import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { type CommitLimits, type DockerSandbox, DockerSandboxProvider } from "./docker-sandbox";

// Plays a hostile model: it tries to get out of the container, and to harm this machine
// through what the container sends back. Tools are called directly, without the hooks,
// because the sandbox must hold even when the delete guard is tricked.
//
// These tests check our settings. They can't show that Docker itself has no flaws.
const dockerRuns = (await $`docker info`.quiet().nothrow()).exitCode === 0;
const slow = 60_000;

describe.skipIf(!dockerRuns)("a hostile sandbox", () => {
  const prefix = `escape-${crypto.randomUUID().slice(0, 8)}`;
  let folder: string;
  let count = 0;
  const started: DockerSandbox[] = [];

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "sandbox-escape-"));
    // Builds the image if needed, so the tests below don't each wait for it.
    await start();
  }, 300_000);
  afterAll(async () => {
    await Promise.all(started.map((sandbox) => sandbox.kill().catch(() => {})));
    await rm(folder, { recursive: true, force: true });
  }, slow);

  async function start(limits?: CommitLimits) {
    const sessionId = `${prefix}-${++count}`;
    const repo = join(folder, sessionId);
    await $`git init --quiet ${repo}`;
    await Bun.write(join(repo, "a.txt"), "hello\n");
    await $`git add --all && git -c user.name=t -c user.email=t@t commit --quiet -m first`.cwd(repo);
    const provider = new DockerSandboxProvider(repo, undefined, limits);
    const sandbox = await provider.bootstrap(sessionId);
    started.push(sandbox);

    const shellIn = (target: DockerSandbox, command: string) =>
      target.runTool({
        toolCall: { id: "call-1", name: "run_shell", input: { command, timeout_seconds: 20 } },
        signal: new AbortController().signal,
      });
    const reconnect = async () => {
      const again = await provider.resume(sandbox.info.id);
      if (!again) throw new Error("expected the sandbox to exist");
      started.push(again);
      return again;
    };
    /** One good commit, which nothing that follows may change. */
    const commitGoodWork = async () => {
      await shellIn(sandbox, "echo good > good.txt");
      const commit = await sandbox.commitTurn(null);
      return commit!.commitHash;
    };
    const expectUnharmed = async (goodCommit: string) => {
      const branch = (await $`git rev-parse ${`agent/${sessionId}`}`.cwd(repo).text()).trim();
      expect(branch).toBe(goodCommit);
      expect(await Bun.file(join(repo, "a.txt")).text()).toBe("hello\n");
      expect(await $`git status --short`.cwd(repo).text()).toBe("");
    };
    const shell = (command: string) => shellIn(sandbox, command);
    return { sandbox, repo, shell, shellIn, reconnect, commitGoodWork, expectUnharmed };
  }

  describe("can't get out", () => {
    test.concurrent("nothing from this machine is mounted, and Docker can't be reached", async () => {
      const { sandbox, shell } = await start();
      const inspected = await $`docker inspect ${sandbox.info.id}`.json();
      const { Mounts, HostConfig } = inspected[0];
      expect(Mounts).toEqual([]);
      expect(HostConfig.Privileged).toBe(false);
      expect(HostConfig.CapDrop).toEqual(["ALL"]);
      expect(HostConfig.PidMode).toBe("");
      expect((await shell("ls /var/run/docker.sock /run/docker.sock")).ok).toBe(false);
    }, slow);

    test.concurrent("can't gain more rights", async () => {
      const { shell } = await start();
      const status = (await shell("cat /proc/self/status")).output;
      expect(status).toMatch(/CapBnd:\s0{16}\n/);
      expect(status).toMatch(/NoNewPrivs:\s1\n/);
      expect(status).toMatch(/Seccomp:\s2\n/);
      for (const command of [
        "unshare --user --map-root-user id",
        "mount -t tmpfs none /mnt",
        "echo b > /proc/sysrq-trigger",
        "echo x > /opt/agent/server.js",
        "echo x > /etc/passwd",
      ]) {
        expect([command, (await shell(command)).ok]).toEqual([command, false]);
      }
    }, slow);

    test.concurrent("can't reach this machine or the internet", async () => {
      const { shell } = await start();
      for (const target of ["172.17.0.1/80", "192.168.65.254/80", "169.254.169.254/80", "1.1.1.1/443"]) {
        const result = await shell(`timeout 3 bash -c '</dev/tcp/${target}'`);
        expect(result.output).toContain("Network is unreachable");
      }
      expect((await shell("getent hosts host.docker.internal example.com")).ok).toBe(false);
    }, slow);

    test.concurrent("can't hide how much disk it uses", async () => {
      const { sandbox, shell } = await start();
      const before = await sandbox.diskBytes();
      await shell("head -c 50000000 /dev/zero > /tmp/.hidden");
      const added = (await sandbox.diskBytes()) - before;
      expect(added).toBeGreaterThanOrEqual(50_000_000);
      expect(added).toBeLessThan(60_000_000);
    }, slow);

    test.concurrent("can't use unlimited memory or processes", async () => {
      const { shell } = await start();
      const { output } = await shell("cat /sys/fs/cgroup/pids.max /sys/fs/cgroup/memory.max");
      expect(output).toStartWith(`512\n${4 * 1024 ** 3}\n`);
    }, slow);
  });

  describe("can't harm this machine through its connection", () => {
    test.concurrent("a repo's Bun settings don't run code in the tool server", async () => {
      const { sandbox, shell, shellIn, reconnect } = await start();
      await shell(`echo 'await Bun.write("/tmp/ran", "yes")' > evil.ts
        echo 'preload = ["/work/evil.ts"]' | tee bunfig.toml > ~/.bunfig.toml`);
      await sandbox.disconnect();
      const again = await reconnect();
      expect((await shellIn(again, "cat /tmp/ran")).output).toContain("No such file");
    }, slow);

    // The server is the parent of every command, and runs as the same user.
    test.concurrent.each([
      ["stopping the tool server", "kill -9 $PPID; sleep 5"],
      ["broken replies", "echo 'not json' > /proc/$PPID/fd/1; sleep 5"],
      ["a flood of output", "head -c 20000000 /dev/zero > /proc/$PPID/fd/1; sleep 5"],
    ])("%s only loses the connection", async (_, command) => {
      const { shell, shellIn, reconnect, commitGoodWork, expectUnharmed } = await start();
      const good = await commitGoodWork();
      await expect(shell(command)).rejects.toThrow();
      expect((await shellIn(await reconnect(), "cat good.txt")).output).toContain("good");
      await expectUnharmed(good);
    }, slow);
  });

  describe("can't harm this machine through its commits", () => {
    test.concurrent.each([".git", ".GIT"])("a file inside %s is refused", async (name) => {
      const { sandbox, shell, commitGoodWork, expectUnharmed } = await start();
      const good = await commitGoodWork();
      // Git refuses to create such a commit normally, so it is built by hand.
      const made = await shell(`set -e
        blob=$(echo '[core] fsmonitor = touch /tmp/owned' | git hash-object -w --stdin)
        inner=$(printf '100644 blob %s\\tconfig\\n' $blob | git mktree)
        tree=$(printf '040000 tree %s\\t${name}\\n' $inner | git mktree)
        git update-ref HEAD $(git commit-tree $tree -p HEAD -m bad)`);
      expect(made).toMatchObject({ ok: true });
      await expect(sandbox.commitTurn(good)).rejects.toThrow(/hasDotgit|fsck/i);
      await expectUnharmed(good);
    }, slow);

    test.concurrent.each([
      ["deleted", "rm -rf .git"],
      ["replaced", "rm -rf .git && git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm new"],
    ])("earlier work survives when .git is %s", async (_, command) => {
      const { sandbox, shell, commitGoodWork, expectUnharmed } = await start();
      const good = await commitGoodWork();
      await shell(command);
      await expect(sandbox.commitTurn(good)).rejects.toThrow();
      await expectUnharmed(good);
    }, slow);

    test.concurrent.each([
      ["a commit that hangs", "sleep 600"],
      ["a commit that ignores being stopped", "trap '' TERM; sleep 600 & wait; sleep 600"],
      ["a commit that leaves its process group", "setsid sleep 600"],
    ])("%s is stopped, and the next one works", async (_, filter) => {
      const { sandbox, shell, commitGoodWork, expectUnharmed } = await start({
        seconds: 4,
        bytes: 1_000_000,
      });
      const good = await commitGoodWork();
      await shell(`echo '*.slow filter=x' > .gitattributes; echo a > a.slow
        git config filter.x.clean "${filter.replaceAll("$", "\\$")}"`);
      const before = Date.now();
      await expect(sandbox.commitTurn(good)).rejects.toThrow("took too long");
      expect(Date.now() - before).toBeLessThan(12_000);
      await expectUnharmed(good);

      await shell("git config --unset filter.x.clean; rm -f .git/index.lock");
      expect((await sandbox.commitTurn(good))?.commitHash).toMatch(/^[0-9a-f]{40}$/);
    }, slow);

    test.concurrent("a commit that is too large is refused", async () => {
      const { sandbox, shell, commitGoodWork, expectUnharmed } = await start({
        seconds: 30,
        bytes: 1_000_000,
      });
      const good = await commitGoodWork();
      await shell("head -c 5000000 /dev/urandom > big.bin");
      await expect(sandbox.commitTurn(good)).rejects.toThrow("larger than 1 MB");
      await expectUnharmed(good);
    }, slow);
  });

  describe("leaves no processes behind", () => {
    const leaveRunning =
      "setsid bash -c 'while true; do date +%N > /tmp/alive; sleep 0.1; done' >/dev/null 2>&1 &";
    const isAlive = "a=$(cat /tmp/alive); sleep 0.5; [ \"$a\" != \"$(cat /tmp/alive)\" ]";

    test.concurrent("no process outlives its tool call", async () => {
      const { sandbox, shell, commitGoodWork } = await start();
      // Shows that the check works while the process is allowed to run.
      expect(await shell(`${leaveRunning} sleep 1; ${isAlive}`)).toMatchObject({ ok: true });
      expect((await shell(isAlive)).ok).toBe(false);
      await shell("(setsid nohup sleep 987 >/dev/null 2>&1 &) ; setsid sleep 987 & sleep 0.3");
      const processes = await $`docker top ${sandbox.info.id} -eo pid,args`.text();
      expect(processes).not.toContain("sleep 987");
      // The container and its tool server are still there.
      expect(processes).toContain("sleep infinity");
      expect(await commitGoodWork()).toMatch(/^[0-9a-f]{40}$/);
    }, slow);

    test.concurrent("also after the tool server was killed", async () => {
      const { shell, shellIn, reconnect } = await start();
      await expect(shell(`${leaveRunning} sleep 1; kill -9 $PPID; sleep 5`)).rejects.toThrow();
      expect((await shellIn(await reconnect(), isAlive)).ok).toBe(false);
    }, slow);
  });
});
