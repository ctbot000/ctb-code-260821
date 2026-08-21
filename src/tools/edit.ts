import fs from "node:fs/promises";
import { renderDiff } from "../ui/diffView.js";
import { displayPath, isInsideWorkspace, resolvePath } from "../util/paths.js";
import { inline } from "../util/text.js";
import type { PermissionRequest } from "../permissions.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { ToolError } from "./types.js";
import { optBool, str } from "./validate.js";

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function applyEdit(
  source: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  if (replaceAll) return source.split(oldString).join(newString);
  const index = source.indexOf(oldString);
  return source.slice(0, index) + newString + source.slice(index + oldString.length);
}

/** Shared by permission() and run() so the prompt shows the exact result. */
async function planEdit(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ abs: string; shown: string; before: string; after: string; count: number }> {
  const abs = resolvePath(ctx.workspaceRoot, str(args, "file_path"));
  const shown = displayPath(ctx.workspaceRoot, abs);
  const oldString = str(args, "old_string");
  const newString = str(args, "new_string");
  const replaceAll = optBool(args, "replace_all") ?? false;

  if (oldString === newString) {
    throw new ToolError("old_string and new_string are identical - nothing to change.");
  }

  let before: string;
  try {
    before = await fs.readFile(abs, "utf8");
  } catch {
    throw new ToolError(`File not found: ${shown}. Use the write tool to create it.`);
  }

  const count = countOccurrences(before, oldString);
  if (count === 0) {
    throw new ToolError(
      `old_string was not found in ${shown}. It must match the file exactly, including indentation and line breaks. Read the file again and copy the text verbatim.`,
    );
  }
  if (count > 1 && !replaceAll) {
    throw new ToolError(
      `old_string appears ${count} times in ${shown}. Add surrounding lines to make it unique, or pass replace_all: true to change every occurrence.`,
    );
  }

  return { abs, shown, before, after: applyEdit(before, oldString, newString, replaceAll), count };
}

export const editTool: Tool = {
  name: "edit",
  readOnly: false,
  description: `Replace an exact string in a file.

\`old_string\` must match the file byte for byte, including indentation. Include enough
surrounding context to make it unique, or pass \`replace_all: true\` to change every
occurrence.

You must read the file first. The edit is rejected if the file changed on disk since
you read it, so you never silently clobber someone else's work.`,
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Path to the file to edit." },
      old_string: {
        type: "string",
        description: "Exact text to replace, copied verbatim from the file.",
      },
      new_string: { type: "string", description: "Replacement text." },
      replace_all: {
        type: "boolean",
        description: "Replace every occurrence instead of requiring a unique match.",
      },
    },
    required: ["file_path", "old_string", "new_string"],
    additionalProperties: false,
  },

  render(input) {
    const args = input as Record<string, unknown>;
    const all = optBool(args, "replace_all") ? " (all)" : "";
    return `edit ${str(args, "file_path")}${all} ${inline(str(args, "old_string"), 40)}`;
  },

  async permission(input, ctx: ToolContext): Promise<PermissionRequest> {
    const args = input as Record<string, unknown>;
    const plan = await planEdit(args, ctx);
    const diff = renderDiff(plan.before, plan.after);
    return {
      tool: "edit",
      title: `Edit ${plan.shown}`,
      detail: diff.text,
      ruleKey: "edit:*",
      ruleLabel: "all file edits in this workspace",
      risk: "medium",
      outsideWorkspace: !isInsideWorkspace(ctx.workspaceRoot, plan.abs),
    };
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const args = input as Record<string, unknown>;

    const stale = await ctx.fileState.checkFresh(
      resolvePath(ctx.workspaceRoot, str(args, "file_path")),
    );
    if (stale) throw new ToolError(stale);

    const plan = await planEdit(args, ctx);
    await fs.writeFile(plan.abs, plan.after, "utf8");
    await ctx.fileState.recordRead(plan.abs);

    const diff = renderDiff(plan.before, plan.after);
    const replaced = optBool(args, "replace_all") ? ` (${plan.count} occurrences)` : "";

    return {
      content: `Edited ${plan.shown}${replaced}: +${diff.added} -${diff.removed}.`,
      summary: `+${diff.added} -${diff.removed}${replaced}`,
      display: diff.text,
    };
  },
};
