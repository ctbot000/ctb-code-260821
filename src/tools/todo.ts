import { c, style } from "../ui/theme.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { ToolError } from "./types.js";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface Todo {
  content: string;
  status: TodoStatus;
}

/**
 * The task list the agent maintains for multi-step work. Promoting this to a
 * tool (rather than letting the model track steps in prose) gives the harness
 * something to render persistently and lets the user see the plan drift.
 */
export class TodoStore {
  private items: Todo[] = [];

  get(): Todo[] {
    return this.items;
  }

  set(items: Todo[]): void {
    this.items = items;
  }

  clear(): void {
    this.items = [];
  }

  summary(): string {
    if (this.items.length === 0) return "no tasks";
    const done = this.items.filter((t) => t.status === "completed").length;
    return `${done}/${this.items.length} done`;
  }

  render(): string {
    if (this.items.length === 0) return c.muted("  (no tasks)");
    return this.items
      .map((item) => {
        if (item.status === "completed") {
          return `  ${c.ok("[x]")} ${style.dim(item.content)}`;
        }
        if (item.status === "in_progress") {
          return `  ${c.warn("[>]")} ${style.bold(item.content)}`;
        }
        return `  ${c.muted("[ ]")} ${item.content}`;
      })
      .join("\n");
  }
}

function parseTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) {
    throw new ToolError('Invalid "todos": expected an array.');
  }
  return value.map((raw, index) => {
    if (typeof raw !== "object" || raw === null) {
      throw new ToolError(`todos[${index}] must be an object.`);
    }
    const item = raw as Record<string, unknown>;
    const content = item["content"];
    const status = item["status"];
    if (typeof content !== "string" || content.trim() === "") {
      throw new ToolError(`todos[${index}].content must be a non-empty string.`);
    }
    if (status !== "pending" && status !== "in_progress" && status !== "completed") {
      throw new ToolError(
        `todos[${index}].status must be "pending", "in_progress", or "completed".`,
      );
    }
    return { content, status };
  });
}

export const todoTool: Tool = {
  name: "todo_write",
  readOnly: true,
  description: `Record or update the task list for the current piece of work.

Use it when a request has several distinct steps, so the user can see the plan and
what is left. Send the whole list every time - it replaces the previous one.

Keep exactly one task \`in_progress\` at a time, and mark a task \`completed\` as soon
as it is actually done, not in a batch at the end. Skip this tool entirely for
single-step requests; a task list for one obvious action is noise.`,
  inputSchema: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        description: "The complete task list, replacing any previous one.",
        items: {
          type: "object",
          properties: {
            content: { type: "string", description: "What the task is, in imperative form." },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "completed"],
              description: "Current state of this task.",
            },
          },
          required: ["content", "status"],
          additionalProperties: false,
        },
      },
    },
    required: ["todos"],
    additionalProperties: false,
  },

  render() {
    return "todo_write";
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const todos = parseTodos((input as Record<string, unknown>)["todos"]);

    const active = todos.filter((t) => t.status === "in_progress");
    if (active.length > 1) {
      throw new ToolError(
        `Only one task may be in_progress at a time; got ${active.length}.`,
      );
    }

    ctx.todos.set(todos);
    return {
      content: `Task list updated (${ctx.todos.summary()}).`,
      summary: ctx.todos.summary(),
      display: ctx.todos.render(),
    };
  },
};
