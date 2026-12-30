import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SavedEvent } from "./events";
import { loadSentRuns, openSessionStorage } from "./storage";
import { langfuseConfig, sendSessionTraces } from "./trace-export";

const FAKE_KEY = `sk-${"a".repeat(30)}`;
const TOOL_OUTPUT = "contents of a private file";

type OtlpValue = { stringValue?: string; intValue?: number; doubleValue?: number };
type OtlpSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: { key: string; value: OtlpValue }[];
};
type Received = { path: string; headers: Headers; body: string };

let root: string;
let received: Received[];
let respond: () => Response | Promise<Response>;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-traces-"));
  received = [];
  respond = () => Response.json({});
  server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      received.push({
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.text(),
      });
      return respond();
    },
  });
});
afterEach(async () => {
  await server.stop(true);
  await rm(root, { recursive: true, force: true });
});

const callA = { id: "a", name: "run_shell", input: { command: `deploy --key ${FAKE_KEY}` } };
const session: SavedEvent[] = [
  { type: "run_started" },
  { type: "message", message: { role: "user", content: `the task ${FAKE_KEY}` } },
  { type: "turn_started", turn: 1 },
  { type: "model_call_started", purpose: "reply", model: "test-model" },
  {
    type: "model_call_ended",
    ok: true,
    cutOff: false,
    usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, costUsd: 0.25 },
  },
  { type: "message", message: { role: "assistant", content: "", toolCalls: [callA] } },
  { type: "tool_start", ...callA },
  { type: "message", message: { role: "tool", toolCallId: "a", result: { ok: true, output: TOOL_OUTPUT } } },
  { type: "turn_started", turn: 2 },
  { type: "model_call_started", purpose: "reply", model: "test-model" },
  { type: "model_call_ended", ok: false, error: `rejected ${FAKE_KEY}` },
  { type: "session_ended", outcome: "failed", reason: `rejected ${FAKE_KEY}` },
];

async function save(events: SavedEvent[]): Promise<void> {
  const storage = await openSessionStorage(root, "session-1");
  for (const event of events) await storage.log.append(event);
  await storage.close();
}

async function send(options: { baseUrl?: string; timeoutMs?: number } = {}) {
  const warnings: string[] = [];
  const result = await sendSessionTraces(
    root,
    "session-1",
    (message) => warnings.push(message),
    {
      baseUrl: options.baseUrl ?? `http://localhost:${server.port}`,
      secretKey: "sk-lf-test",
      projectId: "project-1",
    },
    options.timeoutMs ?? 5_000,
  );
  return { ...result, warnings };
}

function spans(): OtlpSpan[] {
  return received.flatMap(
    ({ body }) => JSON.parse(body).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[],
  );
}

function attribute(span: OtlpSpan | undefined, key: string): string | number | undefined {
  const value = span?.attributes.find((item) => item.key === key)?.value;
  return value?.stringValue ?? value?.intValue ?? value?.doubleValue;
}

test("sends a run to Langfuse once", async () => {
  await save(session);

  expect(await send()).toEqual({ sent: 1, failed: false, warnings: [] });
  expect(received[0]?.path).toBe("/api/public/otel/v1/traces");
  expect(received[0]?.headers.get("authorization")).toBe("Bearer sk-lf-test");
  expect(received[0]?.headers.get("langfuse-project-id")).toBe("project-1");

  expect(await send()).toEqual({ sent: 0, failed: false, warnings: [] });
  expect(received).toHaveLength(1);
});

test("spans form one tree, in one Langfuse session", async () => {
  await save(session);
  await send();
  const sent = spans();
  const ids = new Set(sent.map(({ spanId }) => spanId));

  expect(new Set(sent.map(({ traceId }) => traceId)).size).toBe(1);
  expect(ids.size).toBe(sent.length);
  expect(sent.filter(({ parentSpanId }) => !parentSpanId).map(({ name }) => name)).toEqual(["session"]);
  for (const { parentSpanId } of sent) if (parentSpanId) expect(ids.has(parentSpanId)).toBe(true);
  for (const span of sent) expect(attribute(span, "langfuse.session.id")).toBe("session-1");
});

test("sends the tokens and our own cost with the model call", async () => {
  await save(session);
  await send();
  const model = spans().find((span) => attribute(span, "gen_ai.usage.input_tokens") !== undefined);

  expect(attribute(model, "langfuse.observation.type")).toBe("generation");
  expect(attribute(model, "gen_ai.request.model")).toBe("test-model");
  expect(Number(attribute(model, "gen_ai.usage.input_tokens"))).toBe(100);
  expect(Number(attribute(model, "gen_ai.usage.output_tokens"))).toBe(10);
  expect(attribute(model, "langfuse.observation.cost_details")).toBe('{"total":0.25}');
});

test("sends the task and tool inputs, but never tool outputs or keys", async () => {
  await save(session);
  await send();
  const text = received.map(({ body }) => body).join();

  expect(text).toContain("the task [hidden]");
  expect(text).toContain("deploy --key [hidden]");
  expect(text).toContain("rejected [hidden]");
  expect(text).toContain(`[not sent: ${TOOL_OUTPUT.length} characters]`);
  expect(text).not.toContain(TOOL_OUTPUT);
  expect(text).not.toContain(FAKE_KEY);
});

test("hides a key whose name and value are separate JSON fields", async () => {
  const input = { aws_secret_access_key: "A".repeat(40), content: `aws_secret_access_key="${"B".repeat(40)}"` };
  await save([
    { type: "run_started" },
    { type: "tool_start", id: "a", name: "edit_file", input },
    { type: "session_ended", outcome: "completed" },
  ]);
  await send();

  expect(received[0]?.body).not.toContain("A".repeat(40));
  expect(received[0]?.body).not.toContain("B".repeat(40));
});

test("a crashed run is sent together with the resumed one", async () => {
  const crashed = session.slice(0, 7);
  await save([...crashed, { type: "run_started" }, { type: "session_resumed" }, { type: "session_ended", outcome: "completed" }]);

  expect((await send()).sent).toBe(2);
  expect(new Set(spans().map(({ traceId }) => traceId)).size).toBe(2);
  const outcomes = spans()
    .filter(({ name }) => name === "session")
    .map((span) => attribute(span, "langfuse.observation.metadata.outcome"));
  expect(outcomes).toEqual(["crashed", "completed"]);
});

test("a long run is sent in several requests", async () => {
  const turns = Array.from({ length: 60 }, (_, i): SavedEvent => ({ type: "turn_started", turn: i + 1 }));
  await save([{ type: "run_started" }, ...turns, { type: "session_ended", outcome: "completed" }]);
  await send();

  expect(received).toHaveLength(2);
  expect(spans()).toHaveLength(61);
});

test("after a failure, the retry sends the same span IDs", async () => {
  await save(session);
  respond = () => new Response("no", { status: 401 });
  const failed = await send();
  const firstIds = spans().map(({ spanId }) => spanId);

  expect(failed).toMatchObject({ sent: 0, failed: true });
  expect(failed.warnings).toHaveLength(1);
  expect(failed.warnings[0]).toContain("Unauthorized");
  expect(failed.warnings[0]).toContain("--trace session-1");
  expect(failed.warnings[0]).not.toContain("sk-lf-test");
  expect((await loadSentRuns(root, "session-1")).size).toBe(0);

  received = [];
  respond = () => Response.json({});
  expect((await send()).sent).toBe(1);
  expect(spans().map(({ spanId }) => spanId)).toEqual(firstIds);
});

test("a server that never answers is given up on", async () => {
  await save(session);
  respond = () => new Promise(() => {});
  const start = Date.now();
  const result = await send({ timeoutMs: 200 });

  expect(result.failed).toBe(true);
  expect(Date.now() - start).toBeLessThan(2_000);
});

test("an unreachable server gives a warning with a reason", async () => {
  await save(session);
  const { failed, warnings } = await send({ baseUrl: "http://localhost:1", timeoutMs: 500 });

  expect(failed).toBe(true);
  expect(warnings[0]).toMatch(/Traces were not sent: \w/);
});

test("reads the settings, and says which are missing", async () => {
  const keys = { LANGFUSE_SECRET_KEY: "sk-lf-x", LANGFUSE_PROJECT_ID: "p" };
  expect(langfuseConfig(keys)).toEqual({
    baseUrl: "https://us.cloud.langfuse.com",
    secretKey: "sk-lf-x",
    projectId: "p",
  });
  expect(langfuseConfig({ ...keys, LANGFUSE_BASE_URL: "http://localhost:3000" })).toMatchObject({
    baseUrl: "http://localhost:3000",
  });

  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  await sendSessionTraces(root, "session-1", warn, langfuseConfig({}));
  expect(warnings).toEqual([]);
  await sendSessionTraces(root, "session-1", warn, langfuseConfig({ LANGFUSE_PROJECT_ID: "p" }));
  expect(warnings).toEqual(["Traces were not sent: LANGFUSE_SECRET_KEY is not set in .env."]);
});
