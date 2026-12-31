import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionFolder } from "../src/storage";
import type { AgentName, AgentRunner, RunInput } from "./agents";
import { grade } from "./grade";
import { miniSweAgent } from "./mini-swe-agent";
import { docker, readPatch, startTaskContainer } from "./task-container";
import { terminalAgent } from "./terminal-agent";

// Both real agents in real containers, with a small made-up task and a fake model.

const IMAGE = "terminal-agent-eval-test";
const RUNNERS: Record<AgentName, AgentRunner> = {
  "terminal-agent": terminalAgent,
  "mini-swe-agent": miniSweAgent,
};
const agents = Object.entries(RUNNERS) as [AgentName, AgentRunner][];

let folder: string;
const requests: Record<string, any>[] = [];

/** The model's name chooses what it does. Every reply uses 1000 tokens in and 100 out. */
const api = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as Record<string, any>;
    requests.push(body);
    if (body.model === "down") {
      return Response.json({ error: { message: "bad key", code: "invalid_api_key" } }, { status: 401 });
    }
    const isMini = body.tools[0].function.name === "bash";
    const turn = body.messages.filter(({ role }: { role: string }) => role === "assistant").length;
    const command =
      body.model === "endless"
        ? "true"
        : body.model === "slow"
          ? "echo partial > new.txt; sleep 100"
          : turn === 0
            ? "pwd; echo fixed > file.txt; echo new > new.txt; (sleep 1000 &)"
            : null;
    const name = isMini ? "bash" : "run_shell";
    const done = "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT";
    const call = command ?? (isMini ? done : null);
    const message = {
      role: "assistant",
      content: "Working.",
      ...(call && {
        tool_calls: [
          { index: 0, id: `call-${turn}`, type: "function", function: { name, arguments: JSON.stringify({ command: call }) } },
        ],
      }),
    };
    const finish_reason = call ? "tool_calls" : "stop";
    const usage = {
      prompt_tokens: 1000,
      completion_tokens: 100,
      total_tokens: 1100,
      prompt_tokens_details: { cached_tokens: 400 },
    };
    const reply = { id: "1", created: 1, model: body.model };
    if (!body.stream) {
      return Response.json({ ...reply, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage });
    }
    const chunk = { ...reply, object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason }], usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  },
});

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "eval-test-"));
  const dockerfile = `FROM --platform=linux/amd64 buildpack-deps:bookworm-scm
    RUN mkdir /app && cd /app && git init --quiet && echo broken > file.txt && git add . \
      && git -c user.name=t -c user.email=t@t commit --quiet -m base`;
  await docker(["build", "--quiet", "--platform=linux/amd64", `--tag=${IMAGE}`, "-"], {
    stdin: new TextEncoder().encode(dockerfile),
  });
  // Passes only if the fix is there. Writes its result the way the real scripts do.
  await Bun.write(
    join(folder, "tests", "test.sh"),
    "mkdir -p /logs/verifier; cd /app; r=0; grep -q fixed file.txt && r=1; echo $r > /logs/verifier/reward.txt; echo done",
  );
}, 300_000);

afterAll(async () => {
  await api.stop(true);
  await rm(folder, { recursive: true });
});

async function run(name: AgentName, model: string, settings: Partial<RunInput["settings"]> = {}) {
  const runner = RUNNERS[name];
  const logFolder = await mkdtemp(join(folder, "log-"));
  const container = await startTaskContainer({ image: IMAGE }, await runner.mounts());
  try {
    const result = await runner.run({
      task: { id: "test", instruction: "Fix file.txt" },
      container,
      settings: { maxTurns: 5, maxCostUsd: 1, maxMinutes: 5, ...settings },
      model: {
        baseUrl: `${api.url.origin}/v1`,
        model,
        maxOutputTokens: 32_000,
        usdPerMillionTokens: { input: 1, cachedInput: 0.1, output: 2 },
      },
      apiKey: "test-key",
      logFolder,
    });
    return { ...result, patch: await readPatch(container) };
  } finally {
    await container.remove();
    const session = Bun.file(join(logFolder, "session-id.txt"));
    if (await session.exists()) {
      const id = (await session.text()).trim();
      await rm(sessionFolder(join(import.meta.dir, ".."), id), { recursive: true, force: true });
    }
  }
}

for (const [name] of agents) {
  test.concurrent(`${name}: finishes, and its changes pass the grading`, async () => {
    const { patch, ...result } = await run(name, "fixes");
    expect(result).toEqual({
      ending: "finished",
      turns: 2,
      inputTokens: 2000,
      cachedInputTokens: 800,
      outputTokens: 200,
    });
    expect(patch).toContain("+fixed");
    expect(patch).toContain("new.txt");
    const task = { image: IMAGE, testsFolder: join(folder, "tests") };
    expect((await grade(task, patch)).passed).toBe(true);
    expect((await grade(task, "")).passed).toBe(false);
  }, 120_000);

  test.concurrent(`${name}: stops at the turn limit`, async () => {
    expect(await run(name, "endless", { maxTurns: 3 })).toMatchObject({ ending: "turn_limit", turns: 3, patch: "" });
  }, 120_000);

  test.concurrent(`${name}: stops at the cost limit`, async () => {
    // One reply costs 600 x $1 + 400 x $0.1 + 100 x $2 per million = $0.00084.
    expect(await run(name, "endless", { maxCostUsd: 0.0016 })).toMatchObject({ ending: "cost_limit", turns: 2 });
  }, 120_000);

  test.concurrent(`${name}: stops at the time limit, and its work is kept`, async () => {
    const result = await run(name, "slow", { maxMinutes: 0.25 });
    expect(result.ending).toBe("time_limit");
    expect(result.patch).toContain("+partial");
  }, 120_000);

  test.concurrent(`${name}: a problem with the API is not the agent's result`, async () => {
    await expect(run(name, "down")).rejects.toThrow("bad key");
  }, 120_000);
}

test("both agents ask the model with the same options", async () => {
  await Promise.all(agents.map(([name]) => run(name, "options")));
  const options = requests
    .filter(({ model }) => model === "options")
    .map(({ messages, tools, stream, stream_options, ...rest }) => JSON.stringify(rest));
  expect(new Set(options)).toEqual(new Set([JSON.stringify({ model: "options", max_tokens: 32_000 })]));
  // The commands run in Linux, whatever this machine is.
  expect(JSON.stringify(requests.map(({ messages }) => messages[1]))).not.toMatch(/Darwin|MacOS/);
}, 120_000);
