import fs from "node:fs/promises";
import { LIMITS } from "../config.js";
import { displayPath, resolvePath } from "../util/paths.js";
import { looksBinary } from "../util/text.js";
import { globFiles } from "./glob.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { ToolError } from "./types.js";
import { optBool, optNum, optStr, str } from "./validate.js";

type OutputMode = "content" | "files_with_matches" | "count";

const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;

interface FileMatches {
  file: string;
  lines: Array<{ lineNo: number; text: string }>;
  total: number;
}

export const grepTool: Tool = {
  name: "grep",
  readOnly: true,
  description: `Search file contents with a regular expression.

The pattern is a JavaScript regular expression. Narrow the search with \`glob\` (for
example \`**/*.ts\`) or \`path\`. Binary files, files over 2MB, and ignored directories
are skipped.

Output modes:
- \`content\` (default) - matching lines with line numbers, optionally with context
- \`files_with_matches\` - just the file paths
- \`count\` - match counts per file

Use this to find where something is defined or used. Use glob when you are looking
for a file by name.`,
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "JavaScript regular expression to search for." },
      path: { type: "string", description: "Directory to search. Defaults to the workspace root." },
      glob: {
        type: "string",
        description: "Restrict the search to files matching this glob, e.g. **/*.ts",
      },
      output_mode: {
        type: "string",
        enum: ["content", "files_with_matches", "count"],
        description: "Shape of the result. Defaults to content.",
      },
      case_insensitive: { type: "boolean", description: "Match case-insensitively." },
      context_lines: {
        type: "number",
        description: "Lines of surrounding context to include in content mode.",
      },
    },
    required: ["pattern"],
    additionalProperties: false,
  },

  render(input) {
    const args = input as Record<string, unknown>;
    const scope = optStr(args, "glob") ?? optStr(args, "path");
    return `grep /${str(args, "pattern")}/${scope ? ` in ${scope}` : ""}`;
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const args = input as Record<string, unknown>;
    const patternSource = str(args, "pattern");
    const mode = (optStr(args, "output_mode") ?? "content") as OutputMode;
    const contextLines = Math.max(0, Math.min(optNum(args, "context_lines") ?? 0, 10));
    const searchRoot = resolvePath(ctx.workspaceRoot, optStr(args, "path") ?? ".");
    const filePattern = optStr(args, "glob") ?? "**/*";

    let regex: RegExp;
    try {
      regex = new RegExp(patternSource, optBool(args, "case_insensitive") ? "i" : "");
    } catch (error) {
      throw new ToolError(
        `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const { files } = await globFiles(filePattern, searchRoot, 5000);

    const results: FileMatches[] = [];
    let totalMatches = 0;
    let filesScanned = 0;
    let hitLimit = false;

    for (const file of files) {
      if (ctx.signal.aborted) break;
      if (totalMatches >= LIMITS.grepMaxMatches) {
        hitLimit = true;
        break;
      }

      let buffer: Buffer;
      try {
        const stat = await fs.stat(file);
        if (stat.size > MAX_SCANNED_FILE_BYTES) continue;
        buffer = await fs.readFile(file);
      } catch {
        continue;
      }
      if (looksBinary(buffer)) continue;

      filesScanned++;
      const lines = buffer.toString("utf8").split("\n");
      const hits: Array<{ lineNo: number; text: string }> = [];
      let fileTotal = 0;

      for (let i = 0; i < lines.length; i++) {
        if (!regex.test(lines[i]!)) continue;
        fileTotal++;
        if (mode === "content" && totalMatches + hits.length < LIMITS.grepMaxMatches) {
          const from = Math.max(0, i - contextLines);
          const to = Math.min(lines.length - 1, i + contextLines);
          for (let k = from; k <= to; k++) {
            if (!hits.some((hit) => hit.lineNo === k + 1)) {
              hits.push({ lineNo: k + 1, text: lines[k]! });
            }
          }
        }
      }

      if (fileTotal > 0) {
        totalMatches += fileTotal;
        results.push({ file, lines: hits.sort((a, b) => a.lineNo - b.lineNo), total: fileTotal });
      }
    }

    if (results.length === 0) {
      return {
        content: `No matches for /${patternSource}/ in ${filesScanned} files.`,
        summary: "no matches",
      };
    }

    const rel = (file: string) => displayPath(ctx.workspaceRoot, file);
    let body: string;

    if (mode === "files_with_matches") {
      body = results.map((r) => rel(r.file)).join("\n");
    } else if (mode === "count") {
      body = results.map((r) => `${rel(r.file)}: ${r.total}`).join("\n");
    } else {
      body = results
        .map((r) => {
          const width = String(Math.max(...r.lines.map((l) => l.lineNo))).length;
          const shownLines = r.lines
            .map((l) => `${String(l.lineNo).padStart(width, " ")}\t${l.text}`)
            .join("\n");
          const omitted = r.total - r.lines.filter((l) => regex.test(l.text)).length;
          return `${rel(r.file)}\n${shownLines}${
            omitted > 0 ? `\n  ... ${omitted} more matches in this file` : ""
          }`;
        })
        .join("\n\n");
    }

    const footer = hitLimit
      ? `\n\n[stopped at ${LIMITS.grepMaxMatches} matches; narrow the pattern or use output_mode: "count"]`
      : "";

    return {
      content: body + footer,
      summary: `${totalMatches} match${totalMatches === 1 ? "" : "es"} in ${results.length} file${
        results.length === 1 ? "" : "s"
      }`,
    };
  },
};
