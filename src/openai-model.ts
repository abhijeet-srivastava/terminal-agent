import type { Message } from "./message";
import type { Model, ModelEvent, ModelInput } from "./model";

/** Settings for any provider with an OpenAI-compatible chat completions API. */
export type OpenAIModelConfig = {
  baseUrl: string;
  model: string;
  /** Includes the model's thinking, which is billed as output. */
  maxOutputTokens: number;
  usdPerMillionTokens: { input: number; cachedInput: number; output: number };
};

export const INFERWAY_QWEN: OpenAIModelConfig = {
  baseUrl: "https://api.inferway.ai/v1",
  model: "qwen/qwen4-35b-a3b-uncensored",
  maxOutputTokens: 32_000,
  usdPerMillionTokens: { input: 0.048, cachedInput: 0.0045, output: 0.288 },
};

export class OpenAIModel implements Model {
  readonly name: string;

  constructor(
    private readonly config: OpenAIModelConfig,
    private readonly apiKey: string,
  ) {
    this.name = config.model;
  }

  async *stream(input: ModelInput): AsyncGenerator<ModelEvent> {
    const { signal } = input;
    const body = JSON.stringify(this.requestBody(input));
    const reply = new ReplyBuilder();
    let failure: Extract<ModelEvent, { type: "error" }> | undefined;

    try {
      const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body,
        signal,
      });
      if (!response.ok || !response.body) {
        yield await httpError(response);
        return;
      }

      for await (const data of readServerSentEvents(response.body)) {
        if (data === "[DONE]") break;
        const chunk = JSON.parse(data) as Chunk;
        if (chunk.error) {
          failure = apiError(chunk.error);
          break;
        }
        const text = reply.add(chunk);
        if (text) yield { type: "reply_text_piece", text };
      }
    } catch (error) {
      signal.throwIfAborted();
      failure = {
        type: "error",
        error: new Error(`Connection to the model failed: ${describe(error)}`),
        retryable: true,
      };
    }

    // Sent even after a failure, because the provider still bills the input.
    yield this.usageEvent(reply, body);
    yield* failure ? [failure] : reply.finish();
  }

  private requestBody({ system, messages, tools }: ModelInput) {
    return {
      model: this.config.model,
      messages: [{ role: "system", content: system }, ...messages.map(toApiMessage)],
      ...(tools.length > 0 && {
        tools: tools.map(({ name, description, inputSchema }) => ({
          type: "function",
          function: { name, description, parameters: inputSchema },
        })),
      }),
      max_tokens: this.config.maxOutputTokens,
      stream: true,
      stream_options: { include_usage: true },
    };
  }

  private usageEvent(reply: ReplyBuilder, body: string): ModelEvent {
    // The cost and context limits depend on this, so estimate if it is missing.
    const inputTokens = reply.usage?.prompt_tokens ?? Math.ceil(body.length / 4);
    const outputTokens = reply.usage?.completion_tokens ?? Math.ceil(reply.outputChars / 4);
    const cached = reply.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const price = this.config.usdPerMillionTokens;
    const costUsd =
      ((inputTokens - cached) * price.input +
        cached * price.cachedInput +
        outputTokens * price.output) /
      1_000_000;
    return { type: "usage_changed", inputTokens, cachedInputTokens: cached, outputTokens, costUsd };
  }
}

type ApiError = { message?: string; code?: string | number | null; type?: string };

type Chunk = {
  error?: ApiError;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
  } | null;
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      tool_calls?: {
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
  }[];
};

/** Collects a streamed reply. Tool calls arrive in fragments, matched by index. */
class ReplyBuilder {
  usage: Chunk["usage"];
  outputChars = 0;
  private finishReason: string | undefined;
  private readonly calls = new Map<number, { id: string; name: string; args: string }>();

  /** Returns the text in this chunk, if any. */
  add(chunk: Chunk): string {
    if (chunk.usage) this.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) this.finishReason = choice.finish_reason;

    for (const part of choice?.delta?.tool_calls ?? []) {
      const call = this.calls.get(part.index) ?? { id: "", name: "", args: "" };
      call.id ||= part.id ?? "";
      call.name ||= part.function?.name ?? "";
      call.args += part.function?.arguments ?? "";
      this.outputChars += part.function?.arguments?.length ?? 0;
      this.calls.set(part.index, call);
    }

    const text = choice?.delta?.content ?? "";
    this.outputChars += text.length;
    return text;
  }

  *finish(): Generator<ModelEvent> {
    switch (this.finishReason) {
      case "stop":
      case "tool_calls":
        for (const { id, name, args } of this.calls.values()) {
          yield {
            type: "tool_call",
            id: id || crypto.randomUUID(),
            name,
            input: parseArguments(args),
          };
        }
        // Some servers say "stop" even when there are tool calls.
        yield { type: "completed", reason: this.calls.size > 0 ? "tool_call" : "finished" };
        return;
      case "length":
        yield { type: "completed", reason: "output_limit" };
        return;
      case undefined:
        yield {
          type: "error",
          error: new Error("The model's reply ended before it was complete"),
          retryable: true,
        };
        return;
      default:
        yield {
          type: "error",
          error: new Error(`The model stopped unexpectedly: ${this.finishReason}`),
          retryable: false,
        };
    }
  }
}

/** Broken JSON is passed on as text. The tool rejects it, and the model sees why. */
function parseArguments(args: string): unknown {
  if (args.trim() === "") return {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function toApiMessage(message: Message) {
  switch (message.role) {
    case "user":
      return { role: "user", content: message.content };
    case "assistant":
      return {
        role: "assistant",
        content: message.content || null,
        ...(message.toolCalls.length > 0 && {
          tool_calls: message.toolCalls.map(({ id, name, input }) => ({
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(asObject(input)) },
          })),
        }),
      };
    case "tool": {
      const { ok, output } = message.result;
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        content: ok ? output : `Error: ${output}`,
      };
    }
  }
}

/** Providers expect arguments to be an object, even when the model sent bad ones. */
function asObject(input: unknown): object {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? input
    : { invalid_arguments: input };
}

async function* readServerSentEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      // Other lines are comments, blank separators or event names.
      if (line.startsWith("data:")) yield line.slice("data:".length).trim();
    }
  }
}

// Worth retrying soon. free_quota_exhausted is also a 429, but resets only daily.
const RETRYABLE_CODES = ["rate_limited", "upstream_timeout", "model_unavailable"];

function apiError(error: ApiError): Extract<ModelEvent, { type: "error" }> {
  return {
    type: "error",
    error: new Error(`Model error: ${error.message ?? error.code ?? "unknown"}`),
    retryable: RETRYABLE_CODES.includes(String(error.code ?? error.type)),
  };
}

async function httpError(response: Response): Promise<ModelEvent> {
  const text = await response.text();
  let details: ApiError | undefined;
  try {
    details = (JSON.parse(text) as { error?: ApiError }).error;
  } catch {
    // Not JSON, for example an HTML page from a proxy.
  }
  const { status } = response;
  const seconds = Number(response.headers.get("Retry-After"));
  return {
    type: "error",
    error: new Error(`Model error (HTTP ${status}): ${details?.message ?? text.slice(0, 300)}`),
    retryable:
      details?.code !== "free_quota_exhausted" &&
      (status === 408 || status === 429 || status >= 500),
    ...(seconds > 0 && { retryAfterMs: seconds * 1_000 }),
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
