import { expect, test } from "bun:test";
import { report } from "./report";
import type { Run } from "./results";
import { costUsd } from "./run";

function run(taskId: string, agent: Run["agent"], changes: Partial<Run> = {}): Run {
  return {
    type: "run", taskId, agent, repo: "ansible/ansible", passed: true, ending: "finished",
    turns: 20, costUsd: 0.01, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, seconds: 60,
    ...changes,
  };
}

test("compares the agents only on tasks that both have done", () => {
  const text = report([
    run("1", "terminal-agent"),
    run("1", "mini-swe-agent", { passed: false, turns: 40 }),
    run("2", "terminal-agent"),
    { type: "run_error", taskId: "2", repo: "ansible/ansible", agent: "mini-swe-agent", error: "API down" },
  ]);
  expect(text).toContain("Tasks done by both agents: 1");
  expect(text).toContain("terminal-agent  passed 1/1 (100%), per task: 20.0 turns, $0.0100, 1.0 min");
  expect(text).toContain("mini-swe-agent  passed 0/1 (0%), per task: 40.0 turns");
  expect(text).toContain("only one agent has done the task: 1");
  expect(text).toContain("Solved by only one agent: terminal-agent 1, mini-swe-agent 0");
});

test("counts a pass at a limit, but shows it apart from finished runs", () => {
  const text = report([
    run("1", "terminal-agent", { ending: "turn_limit", turns: 100 }),
    run("1", "mini-swe-agent"),
  ]);
  expect(text).toContain("terminal-agent  passed 1/1");
  expect(text).toContain("terminal-agent: passed and finished by itself 0, passed within 50 turns 0");
});

test("warns only when more than 10% of an agent's runs stop at the turn limit", () => {
  const results = (stopped: number) =>
    Array.from({ length: 30 }, (_, i) => [
      run(String(i), "terminal-agent", i < stopped ? { ending: "turn_limit" } : {}),
      run(String(i), "mini-swe-agent"),
    ]).flat();
  expect(report(results(3))).not.toContain("WARNING");
  expect(report(results(4)).match(/WARNING/g)).toHaveLength(1);
});

test("cached input is charged at its own price", () => {
  expect(costUsd({ inputTokens: 2_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 }))
    .toBeCloseTo(0.048 + 0.0045 + 0.288);
});
