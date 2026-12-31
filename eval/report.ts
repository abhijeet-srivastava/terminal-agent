import { AGENTS, type AgentName } from "./agents";
import { loadResults, type Result, type Run } from "./results";
import { MAX_TURN_LIMIT_SHARE } from "./settings";
import { REPOS } from "./tasks";

/** Our agent's normal turn limit, which is lower than the benchmark's. */
const NORMAL_TURNS = 50;

/** Pass rate, turns and cost of both agents, overall and per repo. */
export function report(results: Result[]): string {
  const runs = results.filter((result): result is Run => result.type === "run");
  // Only tasks that both agents have done, or the comparison would be unfair.
  const agentsDone = Map.groupBy(runs, ({ taskId }) => taskId);
  const compared = runs.filter(({ taskId }) => agentsDone.get(taskId)?.length === AGENTS.length);
  if (compared.length === 0) return "No task has been done by both agents yet.";

  const lines = [`Tasks done by both agents: ${compared.length / AGENTS.length}`];
  const left = runs.length - compared.length;
  if (left > 0) lines.push(`Left out, because only one agent has done the task: ${left}`);

  for (const repo of [null, ...REPOS]) {
    const inRepo = compared.filter((run) => repo === null || run.repo === repo);
    if (inRepo.length === 0) continue;
    lines.push("", repo ?? "All repos");
    for (const agent of AGENTS) lines.push(agentLine(agent, by(inRepo, agent)));
  }

  lines.push("", "Details");
  for (const agent of AGENTS) lines.push(...details(agent, by(compared, agent)));
  lines.push(`  Solved by only one agent: ${AGENTS.map((agent) => `${agent} ${solvedAlone(compared, agent)}`).join(", ")}`);
  const rejected = results.filter(({ type }) => type === "task_rejected").length;
  if (rejected > 0) lines.push(`  Tasks replaced because they don't work on this machine: ${rejected}`);
  return lines.join("\n");
}

function agentLine(agent: AgentName, runs: Run[]): string {
  const passed = count(runs, (run) => run.passed);
  return (
    `  ${agent.padEnd(15)} passed ${passed}/${runs.length} (${percent(passed / runs.length)})` +
    `, per task: ${average(runs, "turns").toFixed(1)} turns, $${average(runs, "costUsd").toFixed(4)}` +
    `, ${(average(runs, "seconds") / 60).toFixed(1)} min`
  );
}

function details(agent: AgentName, runs: Run[]): string[] {
  const finished = count(runs, (run) => run.passed && run.ending === "finished");
  const early = count(runs, (run) => run.passed && run.turns <= NORMAL_TURNS);
  const endings = [...Map.groupBy(runs, ({ ending }) => ending)].map(([ending, { length }]) => `${ending} ${length}`);
  const lines = [
    `  ${agent}: passed and finished by itself ${finished}, passed within ${NORMAL_TURNS} turns ${early}`,
    `    How its runs ended: ${endings.join(", ")}`,
  ];
  const share = count(runs, ({ ending }) => ending === "turn_limit") / runs.length;
  if (share > MAX_TURN_LIMIT_SHARE) {
    lines.push(`    WARNING: ${percent(share)} of its runs stopped at the turn limit. Revisit the limit.`);
  }
  return lines;
}

function solvedAlone(runs: Run[], agent: AgentName): number {
  const others = new Set(runs.filter((run) => run.agent !== agent && run.passed).map(({ taskId }) => taskId));
  return count(by(runs, agent), (run) => run.passed && !others.has(run.taskId));
}

const by = (runs: Run[], agent: AgentName) => runs.filter((run) => run.agent === agent);
const count = (runs: Run[], test: (run: Run) => boolean) => runs.filter(test).length;
const average = (runs: Run[], key: "turns" | "costUsd" | "seconds") =>
  runs.reduce((sum, run) => sum + run[key], 0) / runs.length;
const percent = (share: number) => `${Math.round(share * 100)}%`;

if (import.meta.main) console.log(report(await loadResults()));
