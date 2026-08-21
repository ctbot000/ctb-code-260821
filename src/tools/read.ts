import fs from "node:fs/promises";
import { LIMITS } from "../config.js";
import { displayPath, resolvePath } from "../util/paths.js";
import { formatBytes, looksBinary, toLines, truncate } from "../util/text.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { ToolError } from "./types.js";
import { optNum, str } from "./validate.js";

export const readTool: Tool = {
  name: "read",
  readOnly: true,
  description: `Read a file from the filesystem.

Returns the file contents with 1-based line numbers in \`cat -n\` style, so you can
refer to exact lines when editing. Use \`offset\` and \`limit\` to page through a large
file instead of reading it whole.

You must read a file before editing or overwriting it - the edit and write tools
reject changes to files they have not seen, and to files that changed on disk since
you read them.`,
  inputSchema: {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description: "Path to the file. Relative paths resolve against the workspace root.",
      },
      offset: {
        type: "number",
        description: "1-based line number to start reading from.",
      },
      limit: {
        type: "number",
        description: "Maximum number of lines to return.",
      },
    },
    required: ["file_path"],
    additionalProperties: false,
  },

  render(input) {
    const p = str(input as Record<string, unknown>, "file_path");
    const offset = optNum(input as Record<string, unknown>, "offset");
    const limit = optNum(input as Record<string, unknown>, "limit");
    const range = offset || limit ? ` [${offset ?? 1}..${offset ?? 1 + (limit ?? 0)}]` : "";
    return `read ${p}${range}`;
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const args = input as Record<string, unknown>;
    const filePath = str(args, "file_path");
    const offset = optNum(args, "offset");
    const limit = optNum(args, "limit");
    const abs = resolvePath(ctx.workspaceRoot, filePath);
    const shown = displayPath(ctx.workspaceRoot, abs);

    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      throw new ToolError(`File not found: ${shown}`);
    }

    if (stat.isDirectory()) {
      throw new ToolError(
        `${shown} is a directory. Use the list tool to see its contents.`,
      );
    }
    if (stat.size > LIMITS.readMaxFileBytes) {
      throw new ToolError(
        `${shown} is ${formatBytes(stat.size)}, larger than the ${formatBytes(
          LIMITS.readMaxFileBytes,
        )} read limit. Use bash with head/sed to sample it.`,
      );
    }

    const buffer = await fs.readFile(abs);
    if (looksBinary(buffer)) {
      await ctx.fileState.recordRead(abs);
      return {
        content: `[binary file: ${shown}, ${formatBytes(stat.size)}]`,
        summary: `binary, ${formatBytes(stat.size)}`,
      };
    }

    const text = buffer.toString("utf8");
    if (text === "") {
      await ctx.fileState.recordRead(abs);
      return { content: `[empty file: ${shown}]`, summary: "empty file" };
    }

    const allLines = toLines(text);
    const start = Math.max(0, (offset ?? 1) - 1);
    const count = limit ?? LIMITS.readMaxLines;
    const slice = allLines.slice(start, start + count);

    const width = String(start + slice.length).length;
    const numbered = slice
      .map((line, i) => `${String(start + i + 1).padStart(width, " ")}\t${line}`)
      .join("\n");

    const remaining = allLines.length - (start + slice.length);
    const footer =
      remaining > 0
        ? `\n\n... [${remaining} more lines. Continue with offset=${start + slice.length + 1}]`
        : "";

    await ctx.fileState.recordRead(abs);

    return {
      content: truncate(numbered, LIMITS.readMaxChars) + footer,
      summary: `${slice.length} line${slice.length === 1 ? "" : "s"}${
        remaining > 0 ? ` of ${allLines.length}` : ""
      }`,
    };
  },
};
