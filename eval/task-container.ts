import { type RunOptions, runBytes } from "../src/docker-sandbox";
import type { Task } from "./tasks";

// Both agents and the grading use containers made here, so that all of them get the
// same CPU, memory and network settings.

export type TaskContainer = {
  id: string;
  /** The repo's folder in the container. */
  folder: string;
  /** The commit the task starts from. Read before an agent could change anything. */
  baseCommit: string;
  remove(): Promise<void>;
};

const running = new Set<string>();

export async function startTaskContainer(
  task: Pick<Task, "image">,
  /** Read-only folders from this machine: where they are here, and in the container. */
  mounts: Record<string, string> = {},
): Promise<TaskContainer> {
  const id = (
    await docker([
      "run",
      "--detach",
      "--init",
      "--label=terminal-agent.eval",
      // The images exist only for this platform. On an Apple Silicon Mac it is emulated.
      "--platform=linux/amd64",
      "--pull=never",
      "--network=none",
      "--security-opt=no-new-privileges",
      "--memory=4g",
      "--cpus=2",
      "--pids-limit=512",
      ...Object.entries(mounts).map(([from, to]) => `--volume=${from}:${to}:ro`),
      "--entrypoint=sleep",
      task.image,
      "infinity",
    ])
  ).trim();
  running.add(id);
  const remove = async () => {
    await docker(["rm", "--force", id]);
    running.delete(id);
  };
  try {
    // A few tasks use /testbed. The grading script looks in the same order.
    const start = "cd /app 2>/dev/null || cd /testbed; pwd; git rev-parse HEAD";
    const [folder, baseCommit] = (await docker(["exec", id, "bash", "-c", start])).trim().split("\n");
    if (!folder || !baseCommit) throw new Error("The image has no repo in /app or /testbed");
    return { id, folder, baseCommit, remove };
  } catch (error) {
    await remove().catch(() => {});
    throw error;
  }
}

/** For when the benchmark is stopped in the middle of a run. */
export async function removeAllContainers(): Promise<void> {
  if (running.size > 0) await docker(["rm", "--force", ...running]);
}

/** Taken the same way for both agents, including new files. */
export async function readPatch({ id, folder, baseCommit }: TaskContainer): Promise<string> {
  // Stops anything the agent left running, so that nothing changes from here on.
  await docker(["restart", "--time=0", id]);
  const script = `git add --all && git diff --cached --binary --no-color --no-ext-diff --no-textconv "$1"`;
  return docker(["exec", `--workdir=${folder}`, id, "bash", "-c", script, "bash", baseCommit], {
    timeoutMs: 120_000,
    maxBytes: 100_000_000,
    what: "Reading the agent's changes",
  });
}

export async function pullImage(task: Task): Promise<void> {
  await docker(["pull", "--quiet", "--platform=linux/amd64", task.image]);
}

/** The images for all 30 tasks don't fit on the disk together. */
export async function removeImage(task: Task): Promise<void> {
  await docker(["image", "rm", task.image]);
}

export async function docker(args: string[], options?: RunOptions): Promise<string> {
  return new TextDecoder().decode(await runBytes(["docker", ...args], options));
}
