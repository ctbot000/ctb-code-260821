import fs from "node:fs/promises";
import path from "node:path";
import { LIMITS } from "../config.js";
import { displayPath, isIgnoredPath, resolvePath } from "../util/paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { ToolError } from "./types.js";
import { optStr, str } from "./validate.js";

/** Collect files matching a glob, newest first, skipping ignored directories. */
export async function globFiles(
  pattern: string,
  searchRoot: string,
  limit: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const matches: string[] = [];
  let truncated = false;

  for await (const entry of fs.glob(pattern, { cwd: searchRoot, withFileTypes: true })) {
    const rel = path.relative(searchRoot, path.join(entry.parentPath, entry.name));
    if (isIgnoredPath(rel)) continue;
    if (!entry.isFile()) continue;
    if (matches.length >= limit * 4) {
      truncated = true;
      break;
    }
    matches.push(path.join(entry.parentPath, entry.name));
  }

  // Sort by mtime descending: recently touched files are usually the relevant ones.
  const withTimes = await Promise.all(
    matches.map(async (file) => {
      try {
        const stat = await fs.stat(file);
        return { file, mtime: stat.mtimeMs };
      } catch {
        return { file, mtime: 0 };
      }
    }),
  );
  withTimes.sort((a, b) => b.mtime - a.mtime);

  const files = withTimes.slice(0, limit).map((entry) => entry.file);
  return { files, truncated: truncated || withTimes.length > limit };
}

export const globTool: Tool = {
  name: "glob",
  readOnly: true,
  description: `Find files by name pattern.

Supports \`*\`, \`**\`, \`?\`, and \`{a,b}\` - for example \`src/**/*.ts\` or \`**/*.{js,jsx}\`.
Results are sorted by modification time, newest first, and common build and vendor
directories (node_modules, .git, dist, target, ...) are skipped.

Use this when you know roughly what a file is called. Use grep when you know what is
inside it.`,
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern, e.g. src/**/*.ts" },
      path: {
        type: "string",
        description: "Directory to search in. Defaults to the workspace root.",
      },
    },
    required: ["pattern"],
    additionalProperties: false,
  },

  render(input) {
    const args = input as Record<string, unknown>;
    const where = optStr(args, "path");
    return `glob ${str(args, "pattern")}${where ? ` in ${where}` : ""}`;
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const args = input as Record<string, unknown>;
    const pattern = str(args, "pattern");
    const searchRoot = resolvePath(ctx.workspaceRoot, optStr(args, "path") ?? ".");

    try {
      await fs.access(searchRoot);
    } catch {
      throw new ToolError(`Directory not found: ${displayPath(ctx.workspaceRoot, searchRoot)}`);
    }

    const { files, truncated } = await globFiles(pattern, searchRoot, LIMITS.globMaxResults);

    if (files.length === 0) {
      return { content: `No files match ${pattern}.`, summary: "no matches" };
    }

    const listing = files.map((file) => displayPath(ctx.workspaceRoot, file)).join("\n");
    const footer = truncated
      ? `\n\n[showing the ${files.length} most recently modified matches; narrow the pattern for more]`
      : "";

    return {
      content: listing + footer,
      summary: `${files.length} file${files.length === 1 ? "" : "s"}${truncated ? "+" : ""}`,
    };
  },
};
