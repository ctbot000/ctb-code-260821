import Anthropic from "@anthropic-ai/sdk";
import { LIMITS } from "./config.js";
import type { FileState } from "./fileState.js";
import type { PermissionEngine } from "./permissions.js";
import type { Session } from "./session.js";
import { getTool, toolDefinitions } from "./tools/index.js";
import { ToolError, type ToolContext, type ToolResult } from "./tools/types.js";
import { c, style } from "./ui/theme.js";
import type { Terminal } from "./ui/terminal.js";
import { truncateLines } from "./util/text.js";

type BetaMessage = Anthropic.Beta.BetaMessage;
type BetaMessageParam = Anthropic.Beta.BetaMessageParam;
type BetaToolUseBlock = Anthropic.Beta.BetaToolUseBlock;
type BetaToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;

export interface AgentDeps {
  client: Anthropic;
  session: Session;
  ui: Terminal;
  permissions: PermissionEngine;
  fileState: FileState;
  systemPrompt: string;
}

export interface TurnOutcome {
  interrupted: boolean;
  iterations: number;
  stopReason: string | null;
  error?: string;
}

/**
 * Optional API features. If the account or model rejects them the agent turns
 * them off once and retries, rather than making the whole session unusable.
 */
interface ApiFeatures {
  compaction: boolean;
  fallbacks: boolean;
}

const MAX_DISPLAY_LINES = 16;

export class Agent {
  private readonly features: ApiFeatures = { compaction: true, fallbacks: true };
  /** True once we have printed the "running without X" notice. */
  private degraded = false;

  constructor(private readonly deps: AgentDeps) {}

  // ------------------------------------------------------------ public API

  async runTurn(userInput: string, signal: AbortSignal): Promise<TurnOutcome> {
    const { session } = this.deps;
    session.messages.push({ role: "user", content: userInput });
    return this.drain(signal);
  }

  /** Continue the loop without adding a new user message (used after /compact). */
  async continueTurn(signal: AbortSignal): Promise<TurnOutcome> {
    return this.drain(signal);
  }

  // ------------------------------------------------------------- main loop

  private async drain(signal: AbortSignal): Promise<TurnOutcome> {
    const { session, ui } = this.deps;
    let iterations = 0;

    while (iterations < LIMITS.maxIterations) {
      if (signal.aborted) return { interrupted: true, iterations, stopReason: null };
      iterations++;

      let message: BetaMessage;
      try {
        message = await this.streamOnce(signal);
      } catch (error) {
        if (error instanceof Anthropic.APIUserAbortError || signal.aborted) {
          return { interrupted: true, iterations, stopReason: null };
        }
        return {
          interrupted: false,
          iterations,
          stopReason: null,
          error: describeApiError(error),
        };
      }

      session.messages.push({ role: "assistant", content: message.content });
      this.recordUsage(message);

      switch (message.stop_reason) {
        case "tool_use": {
          const results = await this.executeTools(message, signal);
          session.messages.push({ role: "user", content: results });
          if (signal.aborted) {
            return { interrupted: true, iterations, stopReason: "tool_use" };
          }
          continue;
        }

        case "pause_turn":
          // A server-side tool hit its iteration cap; resend to let it continue.
          continue;

        case "refusal": {
          const details = (message as { stop_details?: { category?: string | null } })
            .stop_details;
          ui.blank();
          ui.warn(
            `The model declined this request${
              details?.category ? ` (${details.category})` : ""
            }.`,
          );
          return { interrupted: false, iterations, stopReason: "refusal" };
        }

        case "max_tokens":
          ui.blank();
          ui.warn("Response hit the output token limit and was cut off.");
          return { interrupted: false, iterations, stopReason: "max_tokens" };

        default:
          return { interrupted: false, iterations, stopReason: message.stop_reason };
      }
    }

    this.deps.ui.warn(
      `Stopped after ${LIMITS.maxIterations} tool iterations without finishing. Ask it to continue if that was premature.`,
    );
    return { interrupted: false, iterations, stopReason: "max_iterations" };
  }

  // -------------------------------------------------------------- one call

  private buildParams(): Anthropic.Beta.MessageCreateParamsStreaming {
    const { session, systemPrompt } = this.deps;

    const betas: string[] = [];
    if (this.features.compaction) betas.push("compact-2026-01-12");
    if (this.features.fallbacks) betas.push("server-side-fallback-2026-07-01");

    const params: Anthropic.Beta.MessageCreateParamsStreaming = {
      model: session.model.id,
      max_tokens: session.model.maxOutputTokens,
      // One explicit breakpoint after the frozen system prompt, plus top-level
      // auto-caching below for the moving end of the conversation.
      system: [
        { type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } },
      ],
      messages: session.messages,
      tools: toolDefinitions(),
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: session.effort },
      cache_control: { type: "ephemeral" },
      stream: true,
    };

    if (betas.length > 0) params.betas = betas;
    if (this.features.fallbacks) params.fallbacks = "default";
    if (this.features.compaction) {
      params.context_management = { edits: [{ type: "compact_20260112" }] };
    }
    return params;
  }

  private async streamOnce(signal: AbortSignal): Promise<BetaMessage> {
    try {
      return await this.streamAttempt(signal);
    } catch (error) {
      // A rejected optional feature should degrade the session, not end it.
      if (
        error instanceof Anthropic.BadRequestError &&
        (this.features.compaction || this.features.fallbacks)
      ) {
        this.features.compaction = false;
        this.features.fallbacks = false;
        if (!this.degraded) {
          this.degraded = true;
          this.deps.ui.warn(
            "Server-side compaction and refusal fallbacks were rejected; continuing without them.",
          );
        }
        return this.streamAttempt(signal);
      }
      throw error;
    }
  }

  private async streamAttempt(signal: AbortSignal): Promise<BetaMessage> {
    const { client, ui } = this.deps;
    const renderer = new StreamRenderer(ui);

    ui.startSpinner("thinking");

    const stream = client.beta.messages.stream(this.buildParams(), { signal });

    try {
      for await (const event of stream) {
        renderer.handle(event);
      }
      return await stream.finalMessage();
    } finally {
      renderer.finish();
      ui.stopSpinner();
    }
  }

  private recordUsage(message: BetaMessage): void {
    const usage = message.usage;
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    this.deps.session.recordUsage({
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheWriteTokens: cacheWrite,
      cacheReadTokens: cacheRead,
    });
    this.deps.session.lastInputTokens = usage.input_tokens + cacheWrite + cacheRead;
  }

  // --------------------------------------------------------- tool dispatch

  private toolContext(signal: AbortSignal): ToolContext {
    return {
      workspaceRoot: this.deps.session.workspaceRoot,
      fileState: this.deps.fileState,
      permissions: this.deps.permissions,
      signal,
      todos: this.deps.session.todos,
    };
  }

  private async executeTools(
    message: BetaMessage,
    signal: AbortSignal,
  ): Promise<BetaToolResultBlockParam[]> {
    const blocks = message.content.filter(
      (block): block is BetaToolUseBlock => block.type === "tool_use",
    );

    const results = new Array<BetaToolResultBlockParam | undefined>(blocks.length);

    // Read-only calls are safe to run together; anything that mutates state or
    // needs approval runs one at a time so prompts do not interleave.
    const parallel: Array<Promise<void>> = [];

    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index]!;
      const tool = getTool(block.name);

      if (tool?.readOnly) {
        parallel.push(
          this.runOne(block, signal).then((result) => {
            results[index] = result;
          }),
        );
      }
    }
    await Promise.all(parallel);

    for (let index = 0; index < blocks.length; index++) {
      if (results[index]) continue;
      const block = blocks[index]!;
      if (signal.aborted) {
        results[index] = interruptedResult(block.id);
        continue;
      }
      results[index] = await this.runOne(block, signal);
    }

    return results.map((result, index) => result ?? interruptedResult(blocks[index]!.id));
  }

  private async runOne(
    block: BetaToolUseBlock,
    signal: AbortSignal,
  ): Promise<BetaToolResultBlockParam> {
    const { ui, permissions } = this.deps;
    const tool = getTool(block.name);

    if (!tool) {
      return errorResult(block.id, `Unknown tool: ${block.name}`);
    }

    const input = (block.input ?? {}) as Record<string, unknown>;
    const ctx = this.toolContext(signal);

    let header: string;
    try {
      header = tool.render(input);
    } catch {
      header = block.name;
    }
    ui.line(`${c.tool("*")} ${style.bold(header)}`);

    // Permission gate. planning errors (bad args, missing file) surface here
    // first, which is fine - they are the same errors run() would raise.
    if (!tool.readOnly && tool.permission) {
      let request;
      try {
        request = await tool.permission(input, ctx);
      } catch (error) {
        return this.reportToolFailure(block.id, error);
      }

      if (request) {
        const decision = await permissions.request(request);
        if (decision.outcome === "deny") {
          const note = decision.feedback
            ? `The user declined this action and said: ${decision.feedback}`
            : "The user declined this action. Ask what they would like instead.";
          ui.line(`  ${c.muted("|")} ${c.err("declined")}`);
          return errorResult(block.id, note);
        }
      }
    }

    if (signal.aborted) return interruptedResult(block.id);

    ui.startSpinner(header);
    const started = Date.now();
    let result: ToolResult;
    try {
      result = await tool.run(input, ctx);
    } catch (error) {
      ui.stopSpinner();
      return this.reportToolFailure(block.id, error);
    }
    ui.stopSpinner();

    const elapsed = Date.now() - started;
    const status = result.isError ? c.err(result.summary ?? "failed") : c.muted(result.summary ?? "done");
    const timing = elapsed > 1500 ? c.muted(` (${Math.round(elapsed / 1000)}s)`) : "";
    ui.line(`  ${c.muted("|")} ${status}${timing}`);

    if (result.display) {
      const { text } = truncateLines(result.display, MAX_DISPLAY_LINES);
      ui.block(text, "  " + c.muted("|") + " ");
    }

    return {
      type: "tool_result",
      tool_use_id: block.id,
      content: result.content,
      ...(result.isError ? { is_error: true } : {}),
    };
  }

  private reportToolFailure(toolUseId: string, error: unknown): BetaToolResultBlockParam {
    const message =
      error instanceof ToolError
        ? error.message
        : error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error);
    this.deps.ui.line(`  ${c.muted("|")} ${c.err(truncateLines(message, 3).text)}`);
    return errorResult(toolUseId, message);
  }
}

// -------------------------------------------------------------- rendering

/**
 * Turns the raw event stream into terminal output. Kept separate from the
 * agent so the loop is not interleaved with cursor bookkeeping.
 */
class StreamRenderer {
  private mode: "idle" | "thinking" | "text" = "idle";
  private wroteAnything = false;

  constructor(private readonly ui: Terminal) {}

  handle(event: Anthropic.Beta.BetaRawMessageStreamEvent): void {
    if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block.type === "thinking") this.enter("thinking");
      else if (block.type === "text") this.enter("text");
      return;
    }

    if (event.type === "content_block_delta") {
      const delta = event.delta;
      if (delta.type === "thinking_delta" && delta.thinking) {
        this.enter("thinking");
        this.ui.write(c.thinking(delta.thinking));
        this.wroteAnything = true;
      } else if (delta.type === "text_delta" && delta.text) {
        this.enter("text");
        this.ui.write(delta.text);
        this.wroteAnything = true;
      }
      return;
    }

    if (event.type === "content_block_stop" && this.mode !== "idle") {
      if (this.wroteAnything) this.ui.line();
      this.mode = "idle";
      this.wroteAnything = false;
    }
  }

  private enter(mode: "thinking" | "text"): void {
    if (this.mode === mode) return;
    this.ui.stopSpinner();
    if (this.mode !== "idle" && this.wroteAnything) this.ui.line();
    this.mode = mode;
    this.wroteAnything = false;
    if (mode === "thinking") this.ui.line(c.muted("thinking"));
  }

  finish(): void {
    if (this.mode !== "idle" && this.wroteAnything) this.ui.line();
    this.mode = "idle";
    this.wroteAnything = false;
  }
}

// ----------------------------------------------------------------- helpers

function errorResult(toolUseId: string, message: string): BetaToolResultBlockParam {
  return { type: "tool_result", tool_use_id: toolUseId, content: message, is_error: true };
}

function interruptedResult(toolUseId: string): BetaToolResultBlockParam {
  return errorResult(toolUseId, "Interrupted by the user before this tool ran.");
}

export function describeApiError(error: unknown): string {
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

export type { BetaMessageParam };
