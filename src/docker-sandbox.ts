import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CANCEL_RUNNING } from "../sandbox/protocol";
import { DetachedTransport } from "./detached-transport";
import type { Sandbox, SandboxInfo, SandboxProvider, TurnCommit } from "./sandbox";
import type { ToolCall, ToolDefinition, ToolResult } from "./tools";

// Everything that comes out of the container is untrusted: the model can run any
// command in there, including ones that change its copy of the repo.

const WORK_FOLDER = "/work";
const LABEL = "terminal-agent";
/** Longer than any tool may run, so only a stuck connection reaches it. */
const TOOL_CALL_TIMEOUT_MS = 11 * 60_000;

/** For one turn's commit and its copy to this machine together. */
export type CommitLimits = { seconds: number; bytes: number };
const COMMIT_LIMITS: CommitLimits = { seconds: 60, bytes: 100_000_000 };

export class DockerSandboxProvider implements SandboxProvider {
  constructor(
    private readonly repo: string,
    /** Tells the user about slow steps and things they should know. */
    private readonly notify: (message: string) => void = () => {},
    private readonly commitLimits = COMMIT_LIMITS,
  ) {}

  async bootstrap(sessionId: string): Promise<DockerSandbox> {
    // The ID becomes part of a container name and a branch name.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(sessionId)) {
      throw new Error(`Invalid session ID: ${sessionId}`);
    }
    const baseCommit = (await this.git("rev-parse", "HEAD")).trim();
    if ((await this.git("status", "--porcelain")) !== "") {
      this.notify("Your uncommitted changes are not included. The agent starts from your last commit.");
    }
    const hasLockfile = (await this.git("ls-tree", "--name-only", "HEAD", "bun.lock")) !== "";

    const image = await this.ensureImage();
    const branch = `agent/${sessionId}`;
    const id = (
      await docker([
        "run",
        "--detach",
        "--init",
        `--name=terminal-agent-${sessionId}`,
        `--label=${LABEL}.branch=${branch}`,
        `--label=${LABEL}.base=${baseCommit}`,
        // Only the package install below ever needs a network.
        `--network=${hasLockfile ? "bridge" : "none"}`,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=4g",
        "--cpus=2",
        "--pids-limit=512",
        image,
      ])
    ).trim();

    try {
      await this.copyRepoIn(id, branch);
      if (hasLockfile) {
        this.notify("Installing packages. After this, the sandbox goes offline.");
        // Install scripts are off, because they would run code while online.
        await inContainer(id, "bun install --frozen-lockfile --ignore-scripts");
        await docker(["network", "disconnect", "bridge", id]);
      }
      return await this.connect(id, { branch, baseCommit });
    } catch (error) {
      await docker(["rm", "--force", id]).catch(() => {});
      throw error;
    }
  }

  /** The IDs of all agent sandboxes that still exist, running or not. */
  async existingIds(): Promise<Set<string>> {
    const ids = await docker([
      "ps",
      "--all",
      "--no-trunc",
      `--filter=label=${LABEL}.branch`,
      "--format={{.ID}}",
    ]);
    return new Set(ids.split("\n").filter(Boolean));
  }

  async resume(sandboxId: string): Promise<DockerSandbox | null> {
    let labels: Record<string, string>;
    try {
      labels = JSON.parse(
        await docker(["inspect", "--type=container", "--format={{json .Config.Labels}}", sandboxId]),
      );
    } catch (error) {
      // Any other error, such as Docker not running, may be temporary.
      if (/no such/i.test(String(error))) return null;
      throw error;
    }
    const branch = labels[`${LABEL}.branch`];
    const baseCommit = labels[`${LABEL}.base`];
    if (!branch || !baseCommit) throw new Error(`Container ${sandboxId} is not an agent sandbox`);

    // Does nothing if it is already running.
    await docker(["start", sandboxId]);
    return this.connect(sandboxId, { branch, baseCommit });
  }

  private async connect(
    id: string,
    { branch, baseCommit }: { branch: string; baseCommit: string },
  ): Promise<DockerSandbox> {
    // Checked every time, and before the model can run anything.
    const networks: unknown = JSON.parse(
      await docker(["inspect", "--format={{json .NetworkSettings.Networks}}", id]),
    );
    if (Object.keys(networks ?? {}).some((name) => name !== "none")) {
      throw new Error("The sandbox is still connected to a network");
    }

    const client = new Client({ name: "terminal-agent", version: "1.0.0" });
    await client.connect(
      new DetachedTransport([
        "docker",
        "exec",
        "--interactive",
        // Bun runs code named in the current folder's bunfig.toml, so not in the repo.
        "--workdir=/opt/agent",
        id,
        "bun",
        "/opt/agent/server.js",
      ]),
    );
    return new DockerSandbox(
      { id, worktreepath: WORK_FOLDER, branch, baseCommit },
      this.repo,
      client,
      this.commitLimits,
    );
  }

  /** Copies the last commit and its history in. The container never sees the real repo. */
  private async copyRepoIn(id: string, branch: string): Promise<void> {
    const bundle = await runBytes(["git", "-C", this.repo, "bundle", "create", "--quiet", "-", "HEAD"]);
    await inContainer(
      id,
      `cat > /tmp/repo.bundle
       git init --quiet
       git fetch --quiet /tmp/repo.bundle HEAD
       git checkout --quiet -b "$1" FETCH_HEAD
       rm /tmp/repo.bundle
       git config user.name terminal-agent
       git config user.email terminal-agent@localhost
       echo node_modules >> .git/info/exclude`,
      { args: [branch], stdin: bundle },
    );
  }

  /** Builds the image if it doesn't exist. Its tag changes whenever its contents do. */
  private async ensureImage(): Promise<string> {
    const source = join(import.meta.dir, "..", "sandbox");
    const server = await buildToolServer();
    const dockerfile = await Bun.file(join(source, "Dockerfile")).text();

    const hash = new Bun.CryptoHasher("sha256").update(dockerfile).update(server).digest("hex");
    const image = `terminal-agent-sandbox:${hash.slice(0, 16)}`;
    if ((await docker(["images", "--quiet", image])) !== "") return image;

    this.notify("Building the sandbox image. This happens once and can take a minute.");
    const folder = await mkdtemp(join(tmpdir(), "agent-image-"));
    try {
      await Bun.write(join(folder, "Dockerfile"), dockerfile);
      await Bun.write(join(folder, "server.js"), server);
      await docker(["build", "--quiet", `--tag=${image}`, folder]);
      return image;
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  private git(...args: string[]): Promise<string> {
    return run(["git", "-C", this.repo, ...args]);
  }
}

export class DockerSandbox implements Sandbox {
  constructor(
    readonly info: SandboxInfo,
    private readonly repo: string,
    private readonly client: Client,
    private readonly commitLimits: CommitLimits,
  ) {}

  async toolDefinitions(): Promise<ToolDefinition[]> {
    const { tools } = await this.client.listTools();
    return tools.map(({ name, description, inputSchema }) => ({
      name,
      description: description ?? "",
      inputSchema,
    }));
  }

  /** Throws only if the connection is lost. Returns once the tool has really stopped. */
  async runTool({
    toolCall,
    signal,
  }: {
    toolCall: ToolCall;
    signal: AbortSignal;
  }): Promise<ToolResult> {
    signal.throwIfAborted();
    const { name, input } = toolCall;
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { ok: false, output: "The tool's arguments must be a JSON object." };
    }

    const cancel = () => {
      // If this fails, the connection is lost, so the call below fails as well.
      this.client.callTool({ name: CANCEL_RUNNING, arguments: {} }).catch(() => {});
    };
    signal.addEventListener("abort", cancel);
    try {
      const result = await this.client.callTool(
        { name, arguments: input as Record<string, unknown> },
        undefined,
        { timeout: TOOL_CALL_TIMEOUT_MS },
      );
      const content = Array.isArray(result.content) ? result.content : [];
      const output = content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      return { ok: result.isError !== true, output };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  async commitTurn(lastCommit: string | null): Promise<TurnCommit | null> {
    const { baseCommit, branch } = this.info;
    const deadline = Date.now() + this.commitLimits.seconds * 1000;
    const output = await this.runForCommit(
      [
        "bash",
        "-euc",
        // The model could have added git hooks, so they are skipped.
        `git add --all
         git diff --cached --quiet ||
           git -c core.hooksPath=/dev/null commit --quiet --message "Agent changes"
         git rev-parse HEAD`,
      ],
      deadline,
    );
    const head = new TextDecoder().decode(output).trim();
    if (!/^[0-9a-f]{40,64}$/.test(head)) throw new Error("The sandbox returned an invalid commit");

    const since = lastCommit ?? baseCommit;
    if (head !== since) await this.copyCommitsOut(since, branch, deadline);
    return head === lastCommit ? null : { commitHash: head };
  }

  /** Runs a command in the container that must finish by the deadline. */
  private runForCommit(command: string[], deadline: number): Promise<Uint8Array> {
    const secondsLeft = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    return runBytes(
      [
        "docker",
        "exec",
        this.info.id,
        // Stopping "docker exec" would leave the command running in the container.
        // The first signal lets git remove its lock file, so the retry can work.
        "timeout",
        "--kill-after=2",
        String(secondsLeft),
        ...command,
      ],
      {
        // Slightly later, in case the model's processes keep "timeout" from working.
        timeoutMs: (secondsLeft + 4) * 1000,
        timeoutExitCode: 124,
        maxBytes: this.commitLimits.bytes,
        what: "The turn's commit",
      },
    );
  }

  /** Copies new commits to a branch in the real repo, without checking it out. */
  private async copyCommitsOut(since: string, branch: string, deadline: number): Promise<void> {
    const bundle = await this.runForCommit(
      ["git", "bundle", "create", "--quiet", "-", `${since}..HEAD`],
      deadline,
    );
    const folder = await mkdtemp(join(tmpdir(), "agent-commits-"));
    try {
      const file = join(folder, "commits.bundle");
      await Bun.write(file, bundle);
      // Git checks the objects, and refuses if the branch's history was rewritten.
      await runBytes(
        [
          "git",
          "-C",
          this.repo,
          "-c",
          "fetch.fsckObjects=true",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          file,
          `HEAD:refs/heads/${branch}`,
        ],
        { timeoutMs: Math.max(1000, deadline - Date.now()), what: "Copying the turn's commit" },
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  /** Docker measures this, so nothing in the container can fake it. */
  async diskBytes(): Promise<number> {
    const size = await docker(["inspect", "--size", "--format={{.SizeRw}}", this.info.id]);
    if (!/^\d+$/.test(size.trim())) throw new Error("Docker didn't report the sandbox's disk use");
    return Number(size);
  }

  async kill(): Promise<void> {
    await docker(["rm", "--force", this.info.id]);
    await this.disconnect();
  }

  /** Closes the connection but leaves the container running, so it can be resumed. */
  async disconnect(): Promise<void> {
    await this.client.close();
  }
}

/** The tool server as a single file, for "bun server.js [folder of the repo]". */
export async function buildToolServer(): Promise<string> {
  const entrypoint = join(import.meta.dir, "..", "sandbox", "server.ts");
  const build = await Bun.build({ entrypoints: [entrypoint], target: "bun" });
  const server = await build.outputs[0]?.text();
  if (!server) throw new Error("Could not build the sandbox's tool server");
  return server;
}

/** Runs a script in the container's work folder. Stops at the first error. */
function inContainer(
  id: string,
  script: string,
  { args = [], stdin }: { args?: string[]; stdin?: Uint8Array } = {},
): Promise<string> {
  return docker(["exec", "--interactive", id, "bash", "-euc", script, "bash", ...args], stdin);
}

function docker(args: string[], stdin?: Uint8Array): Promise<string> {
  return run(["docker", ...args], stdin);
}

async function run(command: string[], stdin?: Uint8Array): Promise<string> {
  return new TextDecoder().decode(await runBytes(command, { stdin }));
}

export type RunOptions = {
  stdin?: Uint8Array;
  timeoutMs?: number;
  /** The exit code that also means it took too long. */
  timeoutExitCode?: number;
  /** The most output to accept. */
  maxBytes?: number;
  /** Names the step in the messages about limits. */
  what?: string;
};

export async function runBytes(
  command: string[],
  { stdin, timeoutMs, timeoutExitCode, maxBytes = Infinity, what = "The command" }: RunOptions = {},
): Promise<Uint8Array> {
  const child = Bun.spawn(command, {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // Its own process group, so Ctrl-C can't interrupt it, for example mid-commit.
    detached: true,
  });
  let limitReached: string | undefined;
  const stop = (reason: string) => {
    limitReached ??= reason;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // It has already exited.
    }
  };
  const tookTooLong = `${what} took too long and was stopped`;
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop(tookTooLong), timeoutMs);

  const chunks: Uint8Array[] = [];
  let size = 0;
  const readOutput = async () => {
    for await (const chunk of child.stdout) {
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        stop(`${what} is larger than ${maxBytes / 1_000_000} MB`);
      } else chunks.push(chunk);
    }
  };
  let errors = "";
  const readErrors = async () => {
    const decoder = new TextDecoder();
    // Only the end is shown, so a flood isn't kept in memory.
    for await (const chunk of child.stderr) {
      errors = (errors + decoder.decode(chunk, { stream: true })).slice(-10_000);
    }
  };
  try {
    const [exitCode] = await Promise.all([child.exited, readOutput(), readErrors()]);
    if (exitCode === timeoutExitCode) limitReached ??= tookTooLong;
    if (limitReached) throw new Error(limitReached);
    if (exitCode !== 0) {
      throw new Error(`${command.slice(0, 2).join(" ")} failed: ${errors.trim().slice(-1_000)}`);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}
