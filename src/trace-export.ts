import { type Attributes, ROOT_CONTEXT, SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  type IdGenerator,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { hideSecrets } from "./default-hooks";
import type { Message } from "./message";
import { printable, shorten } from "./plain-output";
import { loadSentRuns, loadSession, saveSentRun } from "./storage";
import { buildTraces, type TraceSpan } from "./trace";

export type LangfuseConfig = { baseUrl: string; secretKey: string; projectId: string };

/** For everything together, so a slow Langfuse can't hold up the terminal. */
const SEND_TIMEOUT_MS = 10_000;
/** Keeps each request small, because one tool output can be 16,000 characters. */
const SPANS_PER_REQUEST = 50;

const LANGFUSE_US_CLOUD = "https://us.cloud.langfuse.com";

/** Reads the settings from .env, or says which ones are missing. */
export function langfuseConfig(
  env: Record<string, string | undefined>,
): LangfuseConfig | { missing: string[] } {
  const { LANGFUSE_SECRET_KEY: secretKey, LANGFUSE_PROJECT_ID: projectId } = env;
  if (!secretKey || !projectId) {
    const required = ["LANGFUSE_SECRET_KEY", "LANGFUSE_PROJECT_ID"];
    return { missing: required.filter((name) => !env[name]) };
  }
  return { baseUrl: env.LANGFUSE_BASE_URL || LANGFUSE_US_CLOUD, secretKey, projectId };
}

/**
 * Sends the runs that were not sent yet, including crashed ones. The caller holds the
 * session's lock, so a run without an end can't still be running. Never throws, because
 * the session is over.
 */
export async function sendSessionTraces(
  repo: string,
  sessionId: string,
  warn: (message: string) => void,
  config = langfuseConfig(process.env),
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<{ sent: number; failed: boolean }> {
  let sent = 0;
  if ("missing" in config) {
    // With no settings at all, the user simply doesn't use Langfuse.
    if (config.missing.length === 1) {
      warn(`Traces were not sent: ${config.missing[0]} is not set in .env.`);
    }
    return { sent, failed: false };
  }
  const deadline = Date.now() + timeoutMs;
  try {
    const { events } = await loadSession(repo, sessionId);
    const alreadySent = await loadSentRuns(repo, sessionId);
    for (const run of buildTraces(events)) {
      if (!run.root || alreadySent.has(run.run)) continue;
      await send(toOtelSpans(run.root, sessionId, run.run), config, deadline);
      await saveSentRun(repo, sessionId, run.run);
      sent++;
    }
    return { sent, failed: false };
  } catch (error) {
    // A refused connection gives an error without a message.
    const reason = (error instanceof Error ? error.message : String(error)) || "could not reach Langfuse";
    warn(
      `Traces were not sent: ${shorten(printable(reason).replace(/\s+/g, " "))}. ` +
        `To retry: bun index.ts --repo "${repo}" --trace ${sessionId}`,
    );
    return { sent, failed: true };
  }
}

/**
 * The task, replies and tool inputs are sent. Tool outputs never are, because they hold
 * whole files and command output. They also reach the model, so they are removed there too.
 */
function contentToSend(span: TraceSpan): { input?: unknown; output?: unknown } {
  switch (span.kind) {
    case "tool":
      return { input: span.input };
    case "model":
      return { input: span.newMessages?.map(withoutToolOutput), output: span.output };
    case "session":
    case "turn":
      return { input: span.input, output: span.output };
  }
}

function withoutToolOutput(message: Message): unknown {
  if (message.role !== "tool") return message;
  const { ok, output } = message.result;
  return { ...message, result: { ok, output: `[not sent: ${output.length} characters]` } };
}

/** Converts a run to OpenTelemetry spans, with known key formats hidden. */
export function toOtelSpans(root: TraceSpan, sessionId: string, run: number): ReadableSpan[] {
  const finished = new InMemorySpanExporter();
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": "terminal-agent" }),
    idGenerator: new FixedIds(`${sessionId}/${run}/${root.start.toISOString()}`),
    spanProcessors: [new SimpleSpanProcessor({ exporter: finished })],
  });
  const tracer = provider.getTracer("terminal-agent");

  const convert = (span: TraceSpan, parent = ROOT_CONTEXT): void => {
    const otelSpan = tracer.startSpan(
      hideSecrets(span.name),
      { startTime: span.start, attributes: attributesOf(span, sessionId) },
      parent,
    );
    if (span.level === "error") {
      otelSpan.setStatus({ code: SpanStatusCode.ERROR, message: hideSecrets(span.problem ?? "") });
    }
    const context = trace.setSpan(parent, otelSpan);
    for (const child of span.children) convert(child, context);
    otelSpan.end(span.end);
  };
  convert(root);
  return finished.getFinishedSpans();
}

/** The same run always gets the same IDs, so sending it again can't look like new work. */
class FixedIds implements IdGenerator {
  private count = 0;
  constructor(private readonly seed: string) {}
  generateTraceId = () => hash(this.seed).slice(0, 32);
  generateSpanId = () => hash(`${this.seed}/${this.count++}`).slice(0, 16);
}

function hash(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

const OBSERVATION_TYPES = { session: "agent", turn: "span", model: "generation", tool: "tool" };
const LEVELS = { ok: "DEFAULT", warning: "WARNING", error: "ERROR" };

function attributesOf(span: TraceSpan, sessionId: string): Attributes {
  const attributes: Attributes = {
    // On every span, because Langfuse filters by it span by span.
    "langfuse.session.id": sessionId,
    "langfuse.trace.name": "terminal-agent session",
    "langfuse.observation.type": OBSERVATION_TYPES[span.kind],
    "langfuse.observation.level": LEVELS[span.level],
  };
  if (span.problem) attributes["langfuse.observation.status_message"] = hideSecrets(span.problem);
  for (const [key, value] of Object.entries(span.facts)) {
    attributes[`langfuse.observation.metadata.${key}`] =
      typeof value === "string" ? hideSecrets(value) : value;
  }

  if (span.kind === "session") attributes["gen_ai.operation.name"] = "invoke_agent";
  if (span.kind === "tool") {
    attributes["gen_ai.operation.name"] = "execute_tool";
    attributes["gen_ai.tool.name"] = hideSecrets(span.name);
    attributes["gen_ai.tool.call.id"] = hideSecrets(String(span.facts.call_id));
  }
  if (span.kind === "model") {
    attributes["gen_ai.operation.name"] = "chat";
    if (span.model) attributes["gen_ai.request.model"] = span.model;
  }
  if (span.usage) {
    const { inputTokens, cachedInputTokens = 0, outputTokens, costUsd } = span.usage;
    attributes["gen_ai.usage.input_tokens"] = inputTokens;
    attributes["gen_ai.usage.cache_read.input_tokens"] = cachedInputTokens;
    attributes["gen_ai.usage.output_tokens"] = outputTokens;
    // Our own price, so Langfuse doesn't have to know the model.
    attributes["langfuse.observation.cost_details"] = JSON.stringify({ total: costUsd });
  }

  const { input, output } = contentToSend(span);
  if (input !== undefined) attributes["langfuse.observation.input"] = safeJson(input);
  if (output !== undefined) attributes["langfuse.observation.output"] = safeJson(output);
  return attributes;
}

/**
 * Hides keys twice: inside each text, where JSON has not escaped the quotes yet, and
 * in the whole JSON, where a key's name and value are next to each other.
 */
function safeJson(value: unknown): string {
  const cleaned = JSON.stringify(value, (_, item) =>
    typeof item === "string" ? hideSecrets(item) : item,
  );
  return hideSecrets(cleaned ?? "null");
}

async function send(
  spans: ReadableSpan[],
  config: LangfuseConfig,
  deadline: number,
): Promise<void> {
  const timeLeft = Math.max(1, deadline - Date.now());
  const exporter = new OTLPTraceExporter({
    url: `${config.baseUrl.replace(/\/+$/, "")}/api/public/otel/v1/traces`,
    headers: {
      Authorization: `Bearer ${config.secretKey}`,
      "langfuse-project-id": config.projectId,
      // Without this, Langfuse can show the trace up to 10 minutes late.
      "x-langfuse-ingestion-version": "4",
    },
    timeoutMillis: timeLeft,
  });
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error("Langfuse took too long to answer")), timeLeft);
  try {
    for (let i = 0; i < spans.length; i += SPANS_PER_REQUEST) {
      const request = new Promise<void>((resolve, reject) => {
        exporter.export(spans.slice(i, i + SPANS_PER_REQUEST), ({ code, error }) =>
          code === 0 ? resolve() : reject(error ?? new Error("Langfuse did not accept the trace")),
        );
      });
      await Promise.race([request, late.promise]);
    }
  } finally {
    clearTimeout(timer);
    // Not awaited, because it waits for requests that are still open.
    exporter.shutdown().catch(() => {});
  }
}
