/**
 * The provider seam.
 *
 * Everything above this file - the agent loop, the tools, the session, the UI -
 * speaks these neutral types and never imports a vendor SDK. A provider
 * translates them to and from one wire format.
 */

export type StopReason =
  /** The model finished its turn. */
  | "end_turn"
  /** The model wants tools run; `content` carries the tool_use blocks. */
  | "tool_use"
  /** Output hit the token ceiling and was cut off. */
  | "max_tokens"
  /** The model or a safety layer declined. */
  | "refusal";

export interface TextBlock {
  type: "text";
  text: string;
}

/**
 * Reasoning output. `signature` and `data` are opaque provider round-trip
 * tokens - Anthropic requires thinking blocks be echoed back unchanged on the
 * next turn, and drops them silently if the model changed.
 */
export interface ThinkingBlock {
  type: "thinking";
  text: string;
  signature?: string;
  /** Set when the provider returned redacted reasoning instead of text. */
  data?: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock;

export interface Message {
  role: "user" | "assistant";
  content: ContentBlock[];
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
}

export interface CompletionRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens: number;
  /** Reasoning effort. Providers that have no equivalent ignore it. */
  effort?: string;
  signal: AbortSignal;
}

export interface CompletionResult {
  content: ContentBlock[];
  stopReason: StopReason;
  usage: TokenUsage;
  /** Free-form note the UI shows once, e.g. "compaction was rejected". */
  notice?: string;
}

/** Streaming callbacks. A provider calls these as tokens arrive. */
export interface StreamCallbacks {
  onText(delta: string): void;
  onThinking(delta: string): void;
  /** A content block finished; lets the renderer close the current section. */
  onBlockEnd(): void;
}

export interface Provider {
  /** Stable id: "anthropic" or "openai". */
  readonly kind: string;
  readonly modelId: string;
  /** Human label for the banner, e.g. "Opus 5" or "qwen3-coder @ mac-studio". */
  readonly label: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  /** USD per million tokens, or null for a local model that costs nothing. */
  readonly pricing: { input: number; output: number } | null;

  complete(request: CompletionRequest, callbacks: StreamCallbacks): Promise<CompletionResult>;

  /** Turn a thrown error into a sentence a user can act on. */
  describeError(error: unknown): string;
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
}

/** Concatenated text of a message, ignoring reasoning and tool blocks. */
export function textOf(content: ContentBlock[]): string {
  return content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/** Raised by a provider for a configuration problem the user must fix. */
export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
}
