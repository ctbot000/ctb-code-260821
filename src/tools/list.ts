import fs from "node:fs/promises";
import path from "node:path";
import { IGNORED_DIRECTORIES } from "../config.js";
import { displayPath, resolvePath } from "../util/paths.js";
import { formatBytes } from "../util/text.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { ToolError } from "./types.js";
import { optStr } from "./validate.js";

export const listTool: Tool = {
  name: "list",
  readOnly: true,
  description: `List the entries of a directory, with directories first.

Use this to orient yourself in an unfamiliar tree. For finding specific files across
many directories, glob is faster.`,
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Directory to list. Defaults to the workspace root.",
      },
    },
    required: [],
    additionalProperties: false,
  },

  render(input) {
    return `list ${optStr(input as Record<string, unknown>, "path") ?? "."}`;
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const target = resolvePath(
      ctx.workspaceRoot,
      optStr(input as Record<string, unknown>, "path") ?? ".",
    );
    const shown = displayPath(ctx.workspaceRoot, target);

    let entries;
    try {
      entries = await fs.readdir(target, { withFileTypes: true });
    } catch {
      throw new ToolError(`Not a readable directory: ${shown}`);
    }

    const dirs: string[] = [];
    const files: string[] = [];
    let hidden = 0;

    for (const entry of entries) {
      if (IGNORED_DIRECTORIES.has(entry.name)) {
        hidden++;
        continue;
      }
      if (entry.isDirectory()) {
        dirs.push(`${entry.name}/`);
      } else {
        let size = "";
        try {
          size = ` (${formatBytes((await fs.stat(path.join(target, entry.name))).size)})`;
        } catch {
          /* raced away */
        }
        files.push(`${entry.name}${size}`);
      }
    }

    dirs.sort();
    files.sort();

    const body = [...dirs, ...files].join("\n") || "(empty directory)";
    const footer = hidden > 0 ? `\n\n[${hidden} ignored entries hidden]` : "";

    return {
      content: `${shown === "" ? "." : shown}:\n${body}${footer}`,
      summary: `${dirs.length} dirs, ${files.length} files`,
    };
  },
};
