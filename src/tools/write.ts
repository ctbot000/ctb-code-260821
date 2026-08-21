import fs from "node:fs/promises";
import path from "node:path";
import { renderDiff, renderPreview } from "../ui/diffView.js";
import { displayPath, isInsideWorkspace, resolvePath } from "../util/paths.js";
import type { PermissionRequest } from "../permissions.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { ToolError } from "./types.js";
import { pluralize, toLines } from "../util/text.js";
import { str } from "./validate.js";

async function readIfExists(abs: string): Promise<string | null> {
  try {
    return await fs.readFile(abs, "utf8");
  } catch {
    return null;
  }
}

export const writeTool: Tool = {
  name: "write",
  readOnly: false,
  description: `Write a file, creating it or replacing its entire contents.

Prefer the edit tool for changes to an existing file - write replaces everything and
is easy to get wrong on a file you have only partly seen. Use write for new files, or
when you are genuinely rewriting a file end to end.

Overwriting an existing file requires having read it first in this session.
Parent directories are created as needed.`,
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Path to the file to write." },
      content: { type: "string", description: "Full contents to write." },
    },
    required: ["file_path", "content"],
    additionalProperties: false,
  },

  render(input) {
    return `write ${str(input as Record<string, unknown>, "file_path")}`;
  },

  async permission(input, ctx: ToolContext): Promise<PermissionRequest> {
    const args = input as Record<string, unknown>;
    const abs = resolvePath(ctx.workspaceRoot, str(args, "file_path"));
    const content = str(args, "content");
    const shown = displayPath(ctx.workspaceRoot, abs);
    const existing = await readIfExists(abs);
    const outside = !isInsideWorkspace(ctx.workspaceRoot, abs);

    const detail =
      existing === null
        ? renderPreview(content)
        : renderDiff(existing, content).text;

    return {
      tool: "write",
      title: existing === null ? `Create ${shown}` : `Overwrite ${shown}`,
      detail,
      ruleKey: "write:*",
      ruleLabel: "all file writes in this workspace",
      risk: existing === null ? "low" : "medium",
      outsideWorkspace: outside,
    };
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const args = input as Record<string, unknown>;
    const filePath = str(args, "file_path");
    const content = str(args, "content");
    const abs = resolvePath(ctx.workspaceRoot, filePath);
    const shown = displayPath(ctx.workspaceRoot, abs);

    const stale = await ctx.fileState.checkFresh(abs);
    if (stale) throw new ToolError(stale);

    const existing = await readIfExists(abs);

    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
    await ctx.fileState.recordRead(abs);

    const lineCount = content === "" ? 0 : toLines(content).length;

    if (existing === null) {
      return {
        content: `Created ${shown} (${pluralize(lineCount, "line")}).`,
        summary: `created, ${pluralize(lineCount, "line")}`,
      };
    }

    const diff = renderDiff(existing, content);
    return {
      content: `Updated ${shown} (+${diff.added} -${diff.removed}).`,
      summary: `+${diff.added} -${diff.removed}`,
      display: diff.text,
    };
  },
};
