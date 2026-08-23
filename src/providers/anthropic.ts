import Anthropic from "@anthropic-ai/sdk";
import type {
  CompletionRequest,
  CompletionResult,
  ContentBlock,
  Message,
  Provider,
  StopReason,
  StreamCallbacks,
} from "./types.js";
import { ProviderConfigError } from "./types.js";

type BetaContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type BetaMessageParam = Anthropic.Beta.BetaMessageParam;

export interface AnthropicProviderOptions {
  modelId: string;
  label: string;
  contextWindow: number;
  maxOutputTokens: number;
  pricing: { input: number; output: number };
  apiKey?: string;
  baseUrl?: string;
}

/** Optional betas. Rejected ones are switched off for the rest of the session. */
interface Features {
  compaction: boolean;
  fallbacks: boolean;
}

export class AnthropicProvider implements Provider {
  readonly kind = "anthropic";
  readonly modelId: string;
  readonly label: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly pricing: { input: number; output: number };

  private readonly client: Anthropic;
  private readonly features: Features = { compaction: true, fallbacks: true };
  private announcedDegradation = false;

  constructor(options: AnthropicProviderOptions) {
    this.modelId = options.modelId;
    this.label = options.label;
    this.contextWindow = options.contextWindow;
    this.maxOutputTokens = options.maxOutputTokens;
    this.pricing = options.pricing;

    try {
      this.client = new Anthropic({
        maxRetries: 3,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
        ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
      });
    } catch (error) {
      throw new ProviderConfigError(
        `Could not create the Claude API client. Set ANTHROPIC_API_KEY, or sign in with \`ant auth login\`. (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
  }

  async complete(
    request: CompletionRequest,
    callbacks: StreamCallbacks,
  ): Promise<CompletionResult> {
    try {
      return await this.attempt(request, callbacks);
    } catch (error) {
      // A rejected optional beta should degrade the session, not end it.
      if (
        error instanceof Anthropic.BadRequestError &&
        (this.features.compaction || this.features.fallbacks)
      ) {
        this.features.compaction = false;
        this.features.fallbacks = false;
        const result = await this.attempt(request, callbacks);
        if (!this.announcedDegradation) {
          this.announcedDegradation = true;
          result.notice =
            "Server-side compaction and refusal fallbacks were rejected; continuing without them.";
        }
        return result;
      }
      throw error;
    }
  }

  private buildParams(request: CompletionRequest): Anthropic.Beta.MessageCreateParamsStreaming {
    const betas: string[] = [];
    if (this.features.compaction) betas.push("compact-2026-01-12");
    if (this.features.fallbacks) betas.push("server-side-fallback-2026-07-01");

    const params: Anthropic.Beta.MessageCreateParamsStreaming = {
      model: this.modelId,
      max_tokens: request.maxTokens,
      // One explicit breakpoint after the frozen system prompt; the top-level
      // cache_control below auto-caches the moving end of the conversation.
      system: [
        { type: "text", text: request.system, cache_control: { type: "ephemeral" } },
      ],
      messages: request.messages.map(toAnthropicMessage),
      tools: request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema as Anthropic.Beta.BetaTool["input_schema"],
      })),
      thinking: { type: "adaptive", display: "summarized" },
      cache_control: { type: "ephemeral" },
      stream: true,
    };

    if (request.effort) {
      params.output_config = { effort: request.effort as "low" | "medium" | "high" | "xhigh" | "max" };
    }
    if (betas.length > 0) params.betas = betas;
    if (this.features.fallbacks) params.fallbacks = "default";
    if (this.features.compaction) {
      params.context_management = { edits: [{ type: "compact_20260112" }] };
    }
    return params;
  }

  private async attempt(
    request: CompletionRequest,
    callbacks: StreamCallbacks,
  ): Promise<CompletionResult> {
    const stream = this.client.beta.messages.stream(this.buildParams(request), {
      signal: request.signal,
    });

    for await (const event of stream) {
      if (event.type === "content_block_delta") {
        const delta = event.delta;
        if (delta.type === "text_delta" && delta.text) callbacks.onText(delta.text);
        else if (delta.type === "thinking_delta" && delta.thinking) {
          callbacks.onThinking(delta.thinking);
        }
      } else if (event.type === "content_block_stop") {
        callbacks.onBlockEnd();
      }
    }

    const message = await stream.finalMessage();
    const usage = message.usage;

    return {
      content: message.content.map(fromAnthropicBlock).filter((b): b is ContentBlock => b !== null),
      stopReason: mapStopReason(message.stop_reason),
      usage: {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      },
    };
  }

  describeError(error: unknown): string {
    if (error instanceof Anthropic.AuthenticationError) {
      return "Authentication failed. Check ANTHROPIC_API_KEY, or run `ant auth login`.";
    }
    if (error instanceof Anthropic.RateLimitError) {
      return "Rate limited by the API. Wait a moment and try again.";
    }
    if (error instanceof Anthropic.BadRequestError) {
      return `The API rejected the request: ${error.message}`;
    }
    if (error instanceof Anthropic.APIConnectionError) {
      return "Could not reach the API. Check your network connection.";
    }
    if (error instanceof Anthropic.APIError) {
      return `API error ${error.status ?? "?"}: ${error.message}`;
    }
    return error instanceof Error ? error.message : String(error);
  }

  static isAbort(error: unknown): boolean {
    return error instanceof Anthropic.APIUserAbortError;
  }
}

// ------------------------------------------------------------- conversions

function toAnthropicMessage(message: Message): BetaMessageParam {
  const content: BetaContentBlockParam[] = [];

  for (const block of message.content) {
    switch (block.type) {
      case "text":
        content.push({ type: "text", text: block.text });
        break;
      case "thinking":
        // Echoed back verbatim; the signature is what makes it valid.
        if (block.data !== undefined) {
          content.push({ type: "redacted_thinking", data: block.data });
        } else if (block.signature) {
          content.push({ type: "thinking", thinking: block.text, signature: block.signature });
        }
        break;
      case "tool_use":
        content.push({ type: "tool_use", id: block.id, name: block.name, input: block.input });
        break;
      case "tool_result":
        content.push({
          type: "tool_result",
          tool_use_id: block.toolUseId,
          content: block.content,
          ...(block.isError ? { is_error: true } : {}),
        });
        break;
    }
  }

  return { role: message.role, content };
}

function fromAnthropicBlock(block: Anthropic.Beta.BetaContentBlock): ContentBlock | null {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return { type: "thinking", text: block.thinking, signature: block.signature };
    case "redacted_thinking":
      return { type: "thinking", text: "", data: block.data };
    case "tool_use":
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: (block.input ?? {}) as Record<string, unknown>,
      };
    default:
      // Server-tool and compaction blocks are not part of the neutral model.
      return null;
  }
}

function mapStopReason(reason: string | null): StopReason {
  switch (reason) {
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}
