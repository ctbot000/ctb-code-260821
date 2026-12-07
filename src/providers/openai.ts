import type {
  CompletionRequest,
  CompletionResult,
  ContentBlock,
  Message,
  Provider,
  StopReason,
  StreamCallbacks,
  ToolUseBlock,
} from "./types.js";

/**
 * Provider for any server that speaks the OpenAI chat-completions API:
 * Ollama, llama.cpp's llama-server, LM Studio, vLLM, and OpenAI itself.
 *
 * This is what makes a remote local model usable. It deliberately assumes very
 * little: chat completions, SSE streaming, and (optionally) function calling.
 */

export interface OpenAIProviderOptions {
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  contextWindow: number;
  maxOutputTokens: number;
  label?: string;
  pricing?: { input: number; output: number } | null;
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface StreamingToolCall {
  id: string;
  name: string;
  args: string;
}

export class OpenAIProvider implements Provider {
  readonly kind = "openai";
  readonly modelId: string;
  readonly label: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly pricing: { input: number; output: number } | null;

  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  /** Dropped after the server rejects them once. */
  private sendUsageOption = true;

  constructor(options: OpenAIProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.modelId = options.modelId;
    this.apiKey = options.apiKey;
    this.contextWindow = options.contextWindow;
    this.maxOutputTokens = options.maxOutputTokens;
    this.pricing = options.pricing ?? null;
    this.label = options.label ?? `${options.modelId} @ ${hostOf(this.baseUrl)}`;
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      // Local servers ignore this; sending a placeholder keeps the ones that
      // insist on a bearer token happy.
      authorization: `Bearer ${this.apiKey ?? "local"}`,
    };
  }

  async complete(
    request: CompletionRequest,
    callbacks: StreamCallbacks,
  ): Promise<CompletionResult> {
    try {
      return await this.attempt(request, callbacks, this.sendUsageOption);
    } catch (error) {
      // `stream_options` is standard but not universal. Retry once without it.
      if (this.sendUsageOption && error instanceof BadRequest) {
        this.sendUsageOption = false;
        return this.attempt(request, callbacks, false);
      }
      throw error;
    }
  }

  private async attempt(
    request: CompletionRequest,
    callbacks: StreamCallbacks,
    includeUsage: boolean,
  ): Promise<CompletionResult> {
    const body: Record<string, unknown> = {
      model: this.modelId,
      messages: toOpenAIMessages(request.system, request.messages),
      max_tokens: request.maxTokens,
      stream: true,
    };
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
    }
    if (includeUsage) body["stream_options"] = { include_usage: true };

    const response = await this.post("/chat/completions", body, request.signal);
    return this.readStream(response, callbacks, new Set(request.tools.map((t) => t.name)));
  }

  private async post(
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ConnectionFailed(this.baseUrl, error);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 400) throw new BadRequest(describeBody(text));
      throw new HttpFailure(response.status, this.baseUrl, describeBody(text));
    }
    if (!response.body) throw new HttpFailure(0, this.baseUrl, "empty response body");
    return response;
  }

  private async readStream(
    response: Response,
    callbacks: StreamCallbacks,
    knownTools: Set<string>,
  ): Promise<CompletionResult> {
    const reasoning = new ReasoningSplitter(callbacks);
    const toolCalls = new Map<number, StreamingToolCall>();
    let finishReason: string | null = null;
    let usage = { prompt: 0, completion: 0 };

    for await (const event of readServerSentEvents(response.body!)) {
      if (event === "[DONE]") break;

      let chunk: any;
      try {
        chunk = JSON.parse(event);
      } catch {
        continue; // keep-alive comment or a partial frame we can safely skip
      }

      if (chunk.error) {
        throw new BadRequest(
          typeof chunk.error === "string" ? chunk.error : JSON.stringify(chunk.error),
        );
      }

      if (chunk.usage) {
        usage = {
          prompt: chunk.usage.prompt_tokens ?? 0,
          completion: chunk.usage.completion_tokens ?? 0,
        };
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta ?? {};

      // Reasoning models expose their scratchpad either as a dedicated field or
      // inline in <think> tags. Handle both so it never lands in the answer.
      const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoningDelta === "string" && reasoningDelta) {
        reasoning.pushThinking(reasoningDelta);
      }
      if (typeof delta.content === "string" && delta.content) {
        reasoning.pushContent(delta.content);
      }

      for (const call of delta.tool_calls ?? []) {
        const index: number = call.index ?? 0;
        const slot = toolCalls.get(index) ?? { id: "", name: "", args: "" };
        if (call.id) slot.id = call.id;
        if (call.function?.name) slot.name += call.function.name;
        if (call.function?.arguments) slot.args += call.function.arguments;
        toolCalls.set(index, slot);
      }
    }

    reasoning.flush();

    let answerText = reasoning.answerText;
    const calls: ToolUseBlock[] = [...toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, call]) => toToolUse(call, index));

    // Smaller models routinely print a tool call as text instead of filling in
    // the tool_calls field - the server then reports finish_reason "stop" with
    // no calls at all. Recover them rather than treating it as a final answer.
    if (calls.length === 0 && knownTools.size > 0) {
      const recovered = recoverTextToolCalls(answerText, knownTools);
      if (recovered.calls.length > 0) {
        calls.push(...recovered.calls);
        answerText = recovered.remainingText;
      }
    }

    // Text held back while it looked like a tool call is real prose after all.
    if (reasoning.heldBack && answerText) callbacks.onText(answerText);
    callbacks.onBlockEnd();

    // Distinguish "the model chose to answer" from "the model tried to call a
    // tool and produced unparseable JSON". Without this the second case looks
    // like a weird answer, and the user has no idea a call was even attempted.
    const notice =
      reasoning.heldBack && calls.length === 0
        ? "The model wrote something shaped like a tool call but not valid JSON, so no tool ran. This usually means the model is too small for agentic work."
        : undefined;

    const content: ContentBlock[] = [];
    if (reasoning.thinkingText) {
      content.push({ type: "thinking", text: reasoning.thinkingText });
    }
    if (answerText) content.push({ type: "text", text: answerText });
    content.push(...calls);

    const hasToolUse = calls.length > 0;

    return {
      content,
      stopReason: mapFinishReason(finishReason, hasToolUse),
      usage: {
        inputTokens: usage.prompt,
        outputTokens: usage.completion,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
      },
      ...(notice ? { notice } : {}),
    };
  }

  /** Model ids the server advertises. Used to make "unknown model" actionable. */
  async listModels(): Promise<string[]> {
    try {
      const response = await fetch(`${this.baseUrl}/models`, { headers: this.headers() });
      if (!response.ok) return [];
      const data = (await response.json()) as { data?: Array<{ id?: string }> };
      return (data.data ?? []).map((entry) => entry.id).filter((id): id is string => !!id);
    } catch {
      return [];
    }
  }

  describeError(error: unknown): string {
    if (error instanceof ConnectionFailed) {
      return `Could not reach the model server at ${error.baseUrl}. Check that it is running, that it is listening on a non-loopback address, and that nothing is blocking the port.`;
    }
    if (error instanceof HttpFailure) {
      if (error.status === 401 || error.status === 403) {
        return `The model server rejected the credentials (HTTP ${error.status}). Set --api-key or CTB260821_API_KEY if it requires one.`;
      }
      if (error.status === 404) {
        return `The model server returned 404 for ${error.baseUrl}/chat/completions. The base URL usually needs to end in /v1.`;
      }
      return `Model server error ${error.status}: ${error.detail}`;
    }
    if (error instanceof BadRequest) {
      return `The model server rejected the request: ${error.message}`;
    }
    return error instanceof Error ? error.message : String(error);
  }
}

// ---------------------------------------------------------------- internals

class ConnectionFailed extends Error {
  constructor(readonly baseUrl: string, override readonly cause: unknown) {
    super(`connection to ${baseUrl} failed`);
    this.name = "ConnectionFailed";
  }
}

class HttpFailure extends Error {
  constructor(readonly status: number, readonly baseUrl: string, readonly detail: string) {
    super(`HTTP ${status} from ${baseUrl}: ${detail}`);
    this.name = "HttpFailure";
  }
}

class BadRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequest";
  }
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function describeBody(text: string): string {
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message ?? parsed?.error ?? parsed?.message;
    if (typeof message === "string") return message;
  } catch {
    /* not JSON */
  }
  return text.slice(0, 400) || "(no detail)";
}

/** Yield the payload of each `data:` frame in an SSE body. */
async function* readServerSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of frame.split("\n")) {
          if (line.startsWith("data:")) yield line.slice(5).trim();
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

/**
 * Routes streamed content into "answer" and "reasoning", handling `<think>`
 * tags that may be split across chunk boundaries.
 */
class ReasoningSplitter {
  answerText = "";
  thinkingText = "";
  /** True when answer text was withheld because it looks like a tool call. */
  heldBack = false;
  private buffer = "";
  private inThink = false;

  constructor(private readonly callbacks: StreamCallbacks) {}

  pushThinking(delta: string): void {
    this.thinkingText += delta;
    this.callbacks.onThinking(delta);
  }

  pushContent(delta: string): void {
    this.buffer += delta;

    for (;;) {
      const tag = this.inThink ? THINK_CLOSE : THINK_OPEN;
      const at = this.buffer.indexOf(tag);

      if (at !== -1) {
        this.emit(this.buffer.slice(0, at));
        this.buffer = this.buffer.slice(at + tag.length);
        this.inThink = !this.inThink;
        continue;
      }

      // Hold back only a tail that could still grow into the tag.
      let hold = 0;
      for (let k = Math.min(tag.length - 1, this.buffer.length); k > 0; k--) {
        if (tag.startsWith(this.buffer.slice(this.buffer.length - k))) {
          hold = k;
          break;
        }
      }
      if (this.buffer.length > hold) {
        this.emit(this.buffer.slice(0, this.buffer.length - hold));
        this.buffer = this.buffer.slice(this.buffer.length - hold);
      }
      return;
    }
  }

  private emit(text: string): void {
    if (!text) return;
    if (this.inThink) {
      this.thinkingText += text;
      this.callbacks.onThinking(text);
      return;
    }

    this.answerText += text;

    // A turn whose answer opens with `{` or `<tool_call>` is almost always a
    // tool call the model failed to structure. Withhold it until the stream
    // ends rather than flashing raw JSON at the user; readStream releases it
    // if recovery does not claim it.
    if (!this.heldBack && this.answerText.trimStart().length > 0) {
      const head = this.answerText.trimStart();
      if (head.startsWith("{") || head.startsWith("<tool_call>")) {
        this.heldBack = true;
      }
    }
    if (!this.heldBack) this.callbacks.onText(text);
  }

  flush(): void {
    this.emit(this.buffer);
    this.buffer = "";
  }
}

/**
 * Parse tool arguments leniently. Small local models routinely wrap the JSON in
 * prose or a code fence; recovering the object is better than failing the call.
 */
export function parseToolArguments(raw: string): Record<string, unknown> {
  const text = raw.trim();
  if (!text) return {};

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through to recovery */
  }

  const start = text.indexOf("{");
  if (start === -1) return {};
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') inString = !inString;
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
        } catch {
          return {};
        }
        return {};
      }
    }
  }
  return {};
}

/** Every balanced `{...}` span in `text`, as [start, end) index pairs. */
function findJsonObjectSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        spans.push([start, i + 1]);
        start = -1;
      }
    }
  }
  return spans;
}

/**
 * Pull tool calls out of text the model wrote instead of structuring.
 *
 * Only objects naming a tool the request actually declared are accepted, so
 * ordinary prose containing JSON is not mistaken for a call.
 */
export function recoverTextToolCalls(
  text: string,
  knownTools: Set<string>,
): { calls: ToolUseBlock[]; remainingText: string } {
  if (!text.includes("{")) return { calls: [], remainingText: text };

  const calls: ToolUseBlock[] = [];
  const consumed: Array<[number, number]> = [];

  findJsonObjectSpans(text).forEach(([from, to]) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(from, to));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;

    const record = parsed as Record<string, unknown>;
    const name = record["name"] ?? record["tool"] ?? record["function"];
    if (typeof name !== "string" || !knownTools.has(name)) return;

    const rawArgs = record["arguments"] ?? record["parameters"] ?? record["input"] ?? {};
    const input =
      typeof rawArgs === "string"
        ? parseToolArguments(rawArgs)
        : rawArgs && typeof rawArgs === "object"
          ? (rawArgs as Record<string, unknown>)
          : {};

    calls.push({ type: "tool_use", id: `recovered_${calls.length}`, name, input });
    consumed.push([from, to]);
  });

  if (calls.length === 0) return { calls: [], remainingText: text };

  let remaining = "";
  let cursor = 0;
  for (const [from, to] of consumed) {
    remaining += text.slice(cursor, from);
    cursor = to;
  }
  remaining += text.slice(cursor);

  // Drop the wrapper tags and fences that framed the calls we just extracted.
  remaining = remaining
    .replace(/<\/?tool_call>/g, "")
    .replace(/```(?:json)?/g, "")
    .trim();

  return { calls, remainingText: remaining };
}

function toToolUse(call: StreamingToolCall, index: number): ToolUseBlock {
  return {
    type: "tool_use",
    // Some servers omit ids entirely; the loop only needs them to be unique.
    id: call.id || `call_${index}`,
    name: call.name,
    input: parseToolArguments(call.args),
  };
}

function mapFinishReason(reason: string | null, hasToolUse: boolean): StopReason {
  // Several servers report "stop" even when they emitted tool calls.
  if (hasToolUse) return "tool_use";
  switch (reason) {
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

// ------------------------------------------------------------- conversions

export function toOpenAIMessages(system: string, messages: Message[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: "system", content: system }];

  for (const message of messages) {
    if (message.role === "assistant") {
      const text = message.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("");
      const calls = message.content.filter(
        (b): b is ToolUseBlock => b.type === "tool_use",
      );

      // Reasoning blocks are intentionally dropped: no portable wire field
      // carries them back, and replaying them as answer text corrupts context.
      out.push({
        role: "assistant",
        content: text || null,
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: JSON.stringify(call.input) },
              })),
            }
          : {}),
      });
      continue;
    }

    // A user turn is either plain input or a batch of tool results, and tool
    // results must each become their own `tool` message.
    const results = message.content.filter((b) => b.type === "tool_result");
    for (const block of results) {
      const result = block as { toolUseId: string; content: string };
      out.push({ role: "tool", tool_call_id: result.toolUseId, content: result.content });
    }

    const text = message.content
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("");
    if (text) out.push({ role: "user", content: text });
  }

  return out;
}
