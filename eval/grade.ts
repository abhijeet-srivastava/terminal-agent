import { docker, startTaskContainer } from "./task-container";
import type { Task } from "./tasks";

/** The same as in the tasks' own settings. */
const TIMEOUT_SECONDS = 3000;

export type Grade = {
  passed: boolean;
  /** The end of the grading script's output, to see why something failed. */
  log: string;
};

/**
 * Applies a patch in a new container and runs the task's own grading script. Throws if
 * the script could not run, so that a broken container never counts as a failed task.
 */
export async function grade(
  task: Pick<Task, "image" | "testsFolder">,
  patch: string,
): Promise<Grade> {
  const container = await startTaskContainer(task, { [task.testsFolder]: "/tests" });
  try {
    const inRepo = ["exec", "--interactive", `--workdir=${container.folder}`, container.id];
    if (patch !== "") {
      await docker([...inRepo, "git", "apply", "--whitespace=nowarn", "-"], {
        stdin: new TextEncoder().encode(patch),
      });
    }
    // The script writes 1 or 0 to reward.txt. A run that hangs counts as failed.
    const output = await docker([
      ...inRepo,
      "bash",
      "-c",
      `timeout --kill-after=10 ${TIMEOUT_SECONDS} bash /tests/test.sh > /tmp/grading.log 2>&1
       code=$?
       if [ $code = 124 ] || [ $code = 137 ]; then echo 0; else cat /logs/verifier/reward.txt; fi
       tail -c 5000 /tmp/grading.log`,
    ]);
    const [reward, ...log] = output.split("\n");
    if (reward !== "0" && reward !== "1") throw new Error(`The grading script gave no result: ${output}`);
    return { passed: reward === "1", log: log.join("\n") };
  } finally {
    await container.remove();
  }
}

/** Says what is wrong with a task, or returns null if it works on this machine. */
export async function findTaskProblem(task: Task): Promise<string | null> {
  const solution = await Bun.file(`${task.solutionFolder}/gold_patch.diff`).text();
  // Together, because grading can take minutes. Both finish before an error is thrown, so
  // no container is left using the image.
  const [solved, unchanged] = await Promise.allSettled([grade(task, solution), grade(task, "")]);
  if (solved.status === "rejected") throw solved.reason;
  if (unchanged.status === "rejected") throw unchanged.reason;
  if (!solved.value.passed) return "The reference solution fails";
  if (unchanged.value.passed) return "It passes without any changes";
  return null;
}
