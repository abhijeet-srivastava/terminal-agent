import { afterEach, expect, test } from "bun:test";
import type { ModelEvent, ModelInput } from "./model";
import { INFERWAY_QWEN, OpenAIModel } from "./openai-model";

// These tests talk to a real local HTTP server, so the network code runs too.
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(async () => {
  await server?.stop(true);
});

type Received = { body: any; auth: string | null };

function serve(respond: () => Response): { model: OpenAIModel; received: Received[] } {
  const received: Received[] = [];
  server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      received.push({
        body: await request.json(),
        auth: request.headers.get("Authorization"),
      });
      return respond();
    },
  });
  const model = new OpenAIModel({ ...INFERWAY_QWEN, baseUrl: `${server.url}v1` }, "test-key");
  return { model, received };
}

const sse = (...chunks: unknown[]) =>
  new Response(
    [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"]
      .map((data) => `data: ${data}\n\n`)
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
const delta = (value: object, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta: value, finish_reason }],
});
const usage = {
  choices: [],
  usage: {
    prompt_tokens: 1_000_000,
    completion_tokens: 1_000_000,
    prompt_tokens_details: { cached_tokens: 400_000 },
  },
};

async function collect(model: OpenAIModel, input: Partial<ModelInput> = {}) {
  const events: ModelEvent[] = [];
  const stream = model.stream({
    system: "be helpful",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    signal: new AbortController().signal,
    ...input,
  });
  for await (const event of stream) events.push(event);
  return events;
}

test("streams text, then usage with the cost, then completed", async () => {
  const { model, received } = serve(() =>
    sse(delta({ content: "Hel" }), delta({ content: "lo" }), delta({}, "stop"), usage),
  );

  expect(await collect(model)).toEqual([
    { type: "reply_text_piece", text: "Hel" },
    { type: "reply_text_piece", text: "lo" },
    {
      type: "usage_changed",
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      outputTokens: 1_000_000,
      // 0.6M at $0.048 + 0.4M cached at $0.0045 + 1M output at $0.288
      costUsd: expect.closeTo(0.0288 + 0.0018 + 0.288, 10),
    },
    { type: "completed", reason: "finished" },
  ]);
  expect(received[0]?.auth).toBe("Bearer test-key");
  expect(received[0]?.body).toMatchObject({
    model: "qwen/qwen4-35b-a3b-uncensored",
    stream: true,
    stream_options: { include_usage: true },
  });
});

test("joins tool calls that arrive in fragments", async () => {
  const part = (index: number, id: string | undefined, name: string | undefined, args: string) =>
    delta({ tool_calls: [{ index, id, function: { name, arguments: args } }] });
  const { model } = serve(() =>
    sse(
      part(0, "a", "read_file", '{"pa'),
      part(1, "b", "git", ""),
      part(0, undefined, undefined, 'th":"x"}'),
      delta({}, "tool_calls"),
    ),
  );

  const events = await collect(model);

  expect(events.filter((event) => event.type !== "usage_changed")).toEqual([
    { type: "tool_call", id: "a", name: "read_file", input: { path: "x" } },
    { type: "tool_call", id: "b", name: "git", input: {} },
    { type: "completed", reason: "tool_call" },
  ]);
});

test("sends the history and tools in the provider's format", async () => {
  const { model, received } = serve(() => sse(delta({}, "stop")));

  await collect(model, {
    messages: [
      { role: "user", content: "fix it" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "a", name: "read_file", input: { path: "x" } },
          { id: "b", name: "git", input: "not json" },
        ],
      },
      { role: "tool", toolCallId: "a", result: { ok: true, output: "text" } },
      { role: "tool", toolCallId: "b", result: { ok: false, output: "bad input" } },
    ],
    tools: [{ name: "git", description: "Run git", inputSchema: { type: "object" } }],
  });

  const call = (id: string, name: string, args: string) => ({
    id,
    type: "function",
    function: { name, arguments: args },
  });
  expect(received[0]?.body.messages).toEqual([
    { role: "system", content: "be helpful" },
    { role: "user", content: "fix it" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        call("a", "read_file", '{"path":"x"}'),
        call("b", "git", '{"invalid_arguments":"not json"}'),
      ],
    },
    { role: "tool", tool_call_id: "a", content: "text" },
    { role: "tool", tool_call_id: "b", content: "Error: bad input" },
  ]);
  expect(received[0]?.body.tools).toEqual([
    {
      type: "function",
      function: { name: "git", description: "Run git", parameters: { type: "object" } },
    },
  ]);
});

test("reports a reply cut off by the output limit", async () => {
  const { model } = serve(() => sse(delta({ content: "Hel" }), delta({}, "length")));

  expect((await collect(model)).at(-1)).toEqual({ type: "completed", reason: "output_limit" });
});

test("estimates usage when the provider sends none", async () => {
  const { model } = serve(() => sse(delta({ content: "x".repeat(400) }), delta({}, "stop")));

  const event = (await collect(model)).find((event) => event.type === "usage_changed");

  expect(event).toMatchObject({ outputTokens: 100 });
  expect(event?.type === "usage_changed" && event.inputTokens).toBeGreaterThan(0);
});

const httpError = (status: number, code: string, headers = {}) =>
  Response.json({ error: { message: `it was ${code}`, code } }, { status, headers });

test.each([
  [429, "rate_limited", true],
  [503, "model_unavailable", true],
  [429, "free_quota_exhausted", false],
  [401, "authentication_error", false],
  [402, "payment_required", false],
  [400, "context_length_exceeded", false],
])("HTTP %d %s: retryable is %p", async (status, code, retryable) => {
  const { model } = serve(() => httpError(status, code));

  const events = await collect(model);

  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: "error", retryable });
  const error = events[0]?.type === "error" ? events[0].error.message : "";
  expect(error).toContain(`it was ${code}`);
});

test("passes on how long the provider asks to wait", async () => {
  const { model } = serve(() => httpError(429, "rate_limited", { "Retry-After": "7" }));

  expect((await collect(model))[0]).toMatchObject({ retryAfterMs: 7_000 });
});

test("an error in the middle of a reply is reported", async () => {
  const { model } = serve(() =>
    sse(delta({ content: "Hel" }), { error: { message: "too slow", code: "upstream_timeout" } }),
  );

  expect((await collect(model)).at(-1)).toMatchObject({ type: "error", retryable: true });
});

test("a reply that just stops can be retried", async () => {
  const { model } = serve(() => sse(delta({ content: "Hel" })));

  expect((await collect(model)).at(-1)).toMatchObject({ type: "error", retryable: true });
});

test("a server that can't be reached can be retried", async () => {
  const { model } = serve(() => sse());
  await server?.stop(true);

  expect((await collect(model)).at(-1)).toMatchObject({ type: "error", retryable: true });
});

test("cancelling throws instead of reporting an error", async () => {
  const controller = new AbortController();
  const { model } = serve(
    () =>
      new Response(
        new ReadableStream({
          start(stream) {
            // Sends one piece, then never finishes.
            const data = JSON.stringify(delta({ content: "Hel" }));
            stream.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
          },
        }),
      ),
  );

  const stream = model.stream({
    system: "",
    messages: [],
    tools: [],
    signal: controller.signal,
  });
  expect((await stream.next()).value).toEqual({ type: "reply_text_piece", text: "Hel" });
  controller.abort();

  await expect(stream.next()).rejects.toThrow();
});
