import { LIMITS } from "./config.js";
import type { FileState } from "./fileState.js";
import type { PermissionEngine } from "./permissions.js";
import type { Provider } from "./providers/types.js";
import type {
  ContentBlock,
  Message,
  StreamCallbacks,
  ToolResultBlock,
  ToolUseBlock,
} from "./providers/types.js";
import type { Session } from "./session.js";
import { getTool, toolSpecs } from "./tools/index.js";
import { ToolError, type ToolContext, type ToolResult } from "./tools/types.js";
import { c, style } from "./ui/theme.js";
import type { Terminal } from "./ui/terminal.js";
import { truncateLines } from "./util/text.js";

export interface AgentDeps {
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

const MAX_DISPLAY_LINES = 16;

export class Agent {
  constructor(private readonly deps: AgentDeps) {}

  private get provider(): Provider {
    return this.deps.session.provider;
  }

  // ------------------------------------------------------------ public API

  async runTurn(userInput: string, signal: AbortSignal): Promise<TurnOutcome> {
    this.deps.session.messages.push({
      role: "user",
      content: [{ type: "text", text: userInput }],
    });
    return this.drain(signal);
  }

  /** Continue without adding a user message (used after /compact). */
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

      let content: ContentBlock[];
      let stopReason: string;

      try {
        const result = await this.streamOnce(signal);
        content = result.content;
        stopReason = result.stopReason;
        if (result.notice) ui.warn(result.notice);
        session.recordUsage(result.usage);
        session.lastInputTokens =
          result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens;
      } catch (error) {
        if (isAbort(error, signal)) {
          return { interrupted: true, iterations, stopReason: null };
        }
        return {
          interrupted: false,
          iterations,
          stopReason: null,
          error: this.provider.describeError(error),
        };
      }

      // A turn with no content at all usually means a local model returned an
      // empty completion; replaying it would loop forever.
      if (content.length === 0) {
        ui.warn("The model returned an empty response.");
        return { interrupted: false, iterations, stopReason: "empty" };
      }

      session.messages.push({ role: "assistant", content });

      switch (stopReason) {
        case "tool_use": {
          const results = await this.executeTools(content, signal);
          session.messages.push({ role: "user", content: results });
          if (signal.aborted) {
            return { interrupted: true, iterations, stopReason: "tool_use" };
          }
          continue;
        }

        case "refusal":
          ui.blank();
          ui.warn("The model declined this request.");
          return { interrupted: false, iterations, stopReason };

        case "max_tokens":
          ui.blank();
          ui.warn("Response hit the output token limit and was cut off.");
          return { interrupted: false, iterations, stopReason };

        default:
          return { interrupted: false, iterations, stopReason };
      }
    }

    this.deps.ui.warn(
      `Stopped after ${LIMITS.maxIterations} tool iterations without finishing. Ask it to continue if that was premature.`,
    );
    return { interrupted: false, iterations, stopReason: "max_iterations" };
  }

  private async streamOnce(signal: AbortSignal) {
    const { ui, session, systemPrompt } = this.deps;
    const renderer = new StreamRenderer(ui);

    ui.startSpinner("thinking");
    try {
      return await this.provider.complete(
        {
          system: systemPrompt,
          messages: session.messages,
          tools: toolSpecs(),
          maxTokens: this.provider.maxOutputTokens,
          effort: session.effort,
          signal,
        },
        renderer,
      );
    } finally {
      renderer.finish();
      ui.stopSpinner();
    }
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
    content: ContentBlock[],
    signal: AbortSignal,
  ): Promise<ToolResultBlock[]> {
    const blocks = content.filter((b): b is ToolUseBlock => b.type === "tool_use");
    const results = new Array<ToolResultBlock | undefined>(blocks.length);

    // Read-only calls are safe together; anything that mutates state or needs
    // approval runs one at a time so prompts never interleave.
    const parallel: Array<Promise<void>> = [];
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index]!;
      if (getTool(block.name)?.readOnly) {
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
      results[index] = signal.aborted
        ? interruptedResult(block.id)
        : await this.runOne(block, signal);
    }

    return results.map((result, index) => result ?? interruptedResult(blocks[index]!.id));
  }

  private async runOne(block: ToolUseBlock, signal: AbortSignal): Promise<ToolResultBlock> {
    const { ui, permissions } = this.deps;
    const tool = getTool(block.name);

    if (!tool) {
      return errorResult(
        block.id,
        `Unknown tool: ${block.name}. Available tools: ${toolSpecs()
          .map((spec) => spec.name)
          .join(", ")}.`,
      );
    }

    const input = block.input ?? {};
    const ctx = this.toolContext(signal);

    let header: string;
    try {
      header = tool.render(input);
    } catch {
      header = block.name;
    }
    ui.line(`${c.tool("*")} ${style.bold(header)}`);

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
          ui.line(`  ${c.muted("|")} ${c.err("declined")}`);
          return errorResult(
            block.id,
            decision.feedback
              ? `The user declined this action and said: ${decision.feedback}`
              : "The user declined this action. Ask what they would like instead.",
          );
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
    const status = result.isError
      ? c.err(result.summary ?? "failed")
      : c.muted(result.summary ?? "done");
    const timing = elapsed > 1500 ? c.muted(` (${Math.round(elapsed / 1000)}s)`) : "";
    ui.line(`  ${c.muted("|")} ${status}${timing}`);

    if (result.display) {
      const { text } = truncateLines(result.display, MAX_DISPLAY_LINES);
      ui.block(text, "  " + c.muted("|") + " ");
    }

    return {
      type: "tool_result",
      toolUseId: block.id,
      content: result.content,
      ...(result.isError ? { isError: true } : {}),
    };
  }

  private reportToolFailure(toolUseId: string, error: unknown): ToolResultBlock {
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
 * Turns provider callbacks into terminal output. It implements StreamCallbacks
 * directly, so a provider never needs to know how anything is displayed.
 */
class StreamRenderer implements StreamCallbacks {
  private mode: "idle" | "thinking" | "text" = "idle";
  private wroteAnything = false;

  constructor(private readonly ui: Terminal) {}

  onText(delta: string): void {
    this.enter("text");
    this.ui.write(delta);
    this.wroteAnything = true;
  }

  onThinking(delta: string): void {
    this.enter("thinking");
    this.ui.write(c.thinking(delta));
    this.wroteAnything = true;
  }

  onBlockEnd(): void {
    if (this.mode === "idle") return;
    if (this.wroteAnything) this.ui.line();
    this.mode = "idle";
    this.wroteAnything = false;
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
    this.onBlockEnd();
  }
}

// ----------------------------------------------------------------- helpers

function errorResult(toolUseId: string, message: string): ToolResultBlock {
  return { type: "tool_result", toolUseId, content: message, isError: true };
}

function interruptedResult(toolUseId: string): ToolResultBlock {
  return errorResult(toolUseId, "Interrupted by the user before this tool ran.");
}

/** Abort surfaces differently per transport; the signal is the reliable tell. */
export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === "AbortError" || name === "APIUserAbortError";
}

export type { Message };
