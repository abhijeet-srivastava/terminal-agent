import { join } from "node:path";
import { SETTINGS } from "./settings";

// The tasks come from SWE-bench Pro V2: https://github.com/scaleapi/SWE-bench_Pro-os

/** The commit of release v2.0.0. Fixed, so the tasks and their grading can't change. */
export const VERSION = "66f92766bba642462d4bbe5479e83f91f9211862";
export const GITHUB_REPO = "scaleapi/SWE-bench_Pro-os";
const IMAGE = "ghcr.io/scaleapi/swe-bench_pro-v2";

const TASKS_FILE = join(import.meta.dir, "tasks.json");
/** Downloads. Not in git, and safe to delete. */
export const CACHE = join(import.meta.dir, ".cache");

/** The Python repos in SWE-bench Pro. */
export const REPOS = [
  "ansible/ansible",
  "internetarchive/openlibrary",
  "qutebrowser/qutebrowser",
] as const;
export type Repo = (typeof REPOS)[number];

export type Task = {
  id: string;
  repo: Repo;
  image: string;
  /** What both agents are told. It never includes the tests or the solution. */
  instruction: string;
  /** Folders on this machine. Mounted only while grading, never for an agent. */
  testsFolder: string;
  solutionFolder: string;
};

/**
 * The contents of tasks.json: every Python task of each repo in a fixed random order.
 * The benchmark takes the first ones, and the next in line replaces a broken task.
 */
export type TaskOrder = Record<Repo, string[]>;

export function orderTasks(ids: string[], seed: number): TaskOrder {
  const inOrder = (repo: Repo) => {
    const prefix = `instance_${repo.replace("/", "__")}-`;
    // Sorting by hash is random, but doesn't depend on the order of the list or on
    // how a language happens to implement its random numbers.
    const hash = (id: string) => new Bun.CryptoHasher("sha256").update(`${seed}:${id}`).digest("hex");
    return ids
      .filter((id) => id.startsWith(prefix))
      .map((id) => ({ id, hash: hash(id) }))
      .sort((a, b) => (a.hash < b.hash ? -1 : 1))
      .map(({ id }) => id);
  };
  return Object.fromEntries(REPOS.map((repo) => [repo, inOrder(repo)])) as TaskOrder;
}

/** Writes tasks.json. Run once, before any agent has run. */
async function chooseTasks(): Promise<TaskOrder> {
  if (await Bun.file(TASKS_FILE).exists()) {
    throw new Error("eval/tasks.json already exists. Changing the tasks would make old results useless.");
  }
  const url = `https://api.github.com/repos/${GITHUB_REPO}/git/trees/${VERSION}:v2/tasks`;
  const { tree, truncated } = (await (await download(url)).json()) as {
    tree: { path: string }[];
    truncated: boolean;
  };
  if (truncated) throw new Error("GitHub returned only part of the task list");
  const order = orderTasks(tree.map(({ path }) => path), SETTINGS.seed);
  await Bun.write(TASKS_FILE, `${JSON.stringify(order, null, 2)}\n`);
  return order;
}

export async function loadTaskOrder(): Promise<TaskOrder> {
  const file = Bun.file(TASKS_FILE);
  if (!(await file.exists())) throw new Error("eval/tasks.json is missing. Run: bun eval/tasks.ts");
  return (await file.json()) as TaskOrder;
}

const TASK_FILES = [
  "instruction.md",
  "solution/gold_patch.diff",
  "tests/config.json",
  "tests/parser.py",
  "tests/run_script.sh",
  "tests/test.sh",
  "tests/test_patch.patch",
];

/** Downloads a task's files, unless an earlier run already did. */
export async function loadTask(repo: Repo, id: string): Promise<Task> {
  const folder = join(CACHE, VERSION, id);
  await Promise.all(
    TASK_FILES.map(async (path) => {
      const file = Bun.file(join(folder, path));
      if (await file.exists()) return;
      const url = `https://raw.githubusercontent.com/${GITHUB_REPO}/${VERSION}/v2/tasks/${id}/${path}`;
      await Bun.write(file, await (await download(url)).bytes());
    }),
  );
  return {
    id,
    repo,
    image: `${IMAGE}:${id}`,
    instruction: await Bun.file(join(folder, "instruction.md")).text(),
    testsFolder: join(folder, "tests"),
    solutionFolder: join(folder, "solution"),
  };
}

export async function download(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${url}: HTTP ${response.status}`);
  return response;
}

if (import.meta.main) {
  const order = await chooseTasks();
  for (const repo of REPOS) console.log(`${repo}: ${order[repo].length} tasks`);
}
