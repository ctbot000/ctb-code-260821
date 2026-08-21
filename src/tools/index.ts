import type Anthropic from "@anthropic-ai/sdk";
import { bashTool } from "./bash.js";
import { editTool } from "./edit.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { listTool } from "./list.js";
import { readTool } from "./read.js";
import { todoTool } from "./todo.js";
import type { Tool } from "./types.js";
import { writeTool } from "./write.js";

/**
 * Tool order is fixed and stable. The tool list is rendered ahead of the system
 * prompt in every request, so reordering it would invalidate the prompt cache
 * for the whole session.
 */
export const TOOLS: Tool[] = [
  readTool,
  writeTool,
  editTool,
  bashTool,
  globTool,
  grepTool,
  listTool,
  todoTool,
];

const BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export function getTool(name: string): Tool | undefined {
  return BY_NAME.get(name);
}

/** Tool definitions in the shape the API expects. */
export function toolDefinitions(): Anthropic.Beta.BetaTool[] {
  return TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
}

export type { Tool, ToolContext, ToolResult } from "./types.js";
export { ToolError } from "./types.js";
export { TodoStore } from "./todo.js";
