import { readdirSync, readFileSync } from "node:fs";

type Process = { pid: number; parent: number; startTime: number };

/**
 * Stops every process that a tool left behind, including ones that moved to their own
 * session. Only for use inside the container.
 *
 * A process whose parent has exited becomes a child of the container's first process.
 * What "docker exec" starts has no parent in here, so it is never touched: that covers
 * another connection's tool server and the commands that make the commits.
 */
export function stopLeftovers(): void {
  const signalled = new Set<number>();
  // Repeated, because a process can start another one just before it is stopped.
  for (let pass = 0; pass < 100; pass++) {
    const found = findLeftovers(listProcesses(), process.pid).filter((pid) => !signalled.has(pid));
    if (found.length === 0) return;
    for (const pid of found) {
      signalled.add(pid);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has already exited.
      }
    }
  }
}

export function findLeftovers(processes: Process[], server: number): number[] {
  // The oldest child of the first process is the container's own command. Stopping it
  // would stop the container.
  const [main] = processes
    .filter(({ parent }) => parent === 1)
    .sort((a, b) => a.startTime - b.startTime || a.pid - b.pid);
  const parents = new Map(processes.map(({ pid, parent }) => [pid, parent]));
  const isLeftover = (pid: number) => {
    if (pid === 1 || pid === server || pid === main?.pid) return false;
    let parent = parents.get(pid);
    // The limit is for a list that changed while it was read.
    for (let i = 0; parent && i < processes.length; i++) {
      if (parent === 1 || parent === server) return true;
      parent = parents.get(parent);
    }
    return false;
  };
  return processes.map(({ pid }) => pid).filter(isLeftover);
}

function listProcesses(): Process[] {
  const processes: Process[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      // The second field is the program's name, which can contain anything.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // Z means it has exited already.
      if (fields[0] === "Z") continue;
      processes.push({ pid: Number(name), parent: Number(fields[1]), startTime: Number(fields[19]) });
    } catch {
      // It exited while the list was being read.
    }
  }
  return processes;
}
