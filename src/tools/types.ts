import type Anthropic from "@anthropic-ai/sdk";
import type { FileState } from "../fileState.js";
import type { PermissionEngine, PermissionRequest } from "../permissions.js";
import type { TodoStore } from "./todo.js";

export interface ToolContext {
  /** Directory the agent was launched in. Writes outside it are flagged. */
  workspaceRoot: string;
  fileState: FileState;
  permissions: PermissionEngine;
  /** Aborted when the user interrupts the turn with Ctrl+C. */
  signal: AbortSignal;
  todos: TodoStore;
}

export interface ToolResult {
  /** Text handed back to the model as the tool_result content. */
  content: string;
  isError?: boolean;
  /** One-line status rendered after the call, e.g. "read 120 lines". */
  summary?: string;
  /** Optional multi-line block rendered under the call (a diff, output tail). */
  display?: string;
}

export interface Tool<Input = Record<string, unknown>> {
  name: string;
  description: string;
  inputSchema: Anthropic.Beta.BetaTool["input_schema"];
  /**
   * Read-only tools are auto-approved and safe to run concurrently. Mutating
   * tools are serialized so the user sees one prompt at a time and so two
   * writes to the same file cannot interleave.
   */
  readOnly: boolean;
  /** Header line for the call, e.g. `read(src/index.ts)`. */
  render(input: Input): string;
  /** Permission gate. Returning null means no approval is needed. */
  permission?(input: Input, ctx: ToolContext): Promise<PermissionRequest | null>;
  run(input: Input, ctx: ToolContext): Promise<ToolResult>;
}

/** Thrown by tools for expected, model-correctable failures. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}
