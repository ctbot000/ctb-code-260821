import { spawn } from "node:child_process";
import { LIMITS } from "../config.js";
import { bashRisk, bashRule, type PermissionRequest } from "../permissions.js";
import { inline, truncate } from "../util/text.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import { optNum, optStr, str } from "./validate.js";

interface ShellResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
}

function runShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ShellResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: process.env["SHELL"] ?? "/bin/sh",
      cwd,
      env: { ...process.env },
      // Own process group, so a timeout kills the whole tree and not just the shell.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const kill = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 2000).unref();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 1000).unref();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    // Cap in-memory buffers so a runaway `yes` cannot exhaust the heap.
    const cap = LIMITS.bashMaxChars * 4;
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString("utf8");
    });

    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code, signal: sig, timedOut, aborted });
    };

    child.on("error", (error) => {
      stderr += String(error instanceof Error ? error.message : error);
      finish(null, null);
    });
    child.on("close", finish);
  });
}

export const bashTool: Tool = {
  name: "bash",
  readOnly: false,
  description: `Run a shell command in the workspace root.

Use this for builds, tests, git, package managers, and any one-off inspection a
dedicated tool does not cover. Prefer the read, edit, glob, and grep tools for file
work - they are faster, they show the user a reviewable diff, and they enforce the
read-before-write check.

Each call starts in the workspace root; \`cd\` does not persist between calls, so chain
directory changes within a single command. Interactive commands will hang until the
timeout - pass non-interactive flags. Output is truncated past ${LIMITS.bashMaxChars} characters.`,
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to run." },
      description: {
        type: "string",
        description:
          "Short present-tense description of what this command does, e.g. 'Run the unit tests'. Shown to the user in the approval prompt.",
      },
      timeout_ms: {
        type: "number",
        description: `Timeout in milliseconds. Default ${LIMITS.bashTimeoutMs}, max ${LIMITS.bashMaxTimeoutMs}.`,
      },
    },
    required: ["command"],
    additionalProperties: false,
  },

  render(input) {
    return `bash ${inline(str(input as Record<string, unknown>, "command"), 90)}`;
  },

  async permission(input): Promise<PermissionRequest> {
    const args = input as Record<string, unknown>;
    const command = str(args, "command");
    const description = optStr(args, "description");
    const rule = bashRule(command);
    return {
      tool: "bash",
      title: description ? `Run: ${description}` : "Run shell command",
      detail: command,
      ruleKey: rule.key,
      ruleLabel: rule.label,
      risk: bashRisk(command),
    };
  },

  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const args = input as Record<string, unknown>;
    const command = str(args, "command");
    const timeoutMs = Math.min(
      optNum(args, "timeout_ms") ?? LIMITS.bashTimeoutMs,
      LIMITS.bashMaxTimeoutMs,
    );

    const started = Date.now();
    const result = await runShell(command, ctx.workspaceRoot, timeoutMs, ctx.signal);
    const elapsed = Date.now() - started;

    const sections: string[] = [];
    if (result.stdout.trim()) sections.push(result.stdout.trimEnd());
    if (result.stderr.trim()) {
      sections.push(`[stderr]\n${result.stderr.trimEnd()}`);
    }

    let body = sections.join("\n\n") || "(no output)";
    body = truncate(body, LIMITS.bashMaxChars);

    if (result.aborted) {
      return {
        content: `Command interrupted by the user after ${elapsed}ms.\n\n${body}`,
        isError: true,
        summary: "interrupted",
      };
    }
    if (result.timedOut) {
      return {
        content: `Command timed out after ${timeoutMs}ms and was killed.\n\n${body}`,
        isError: true,
        summary: `timed out after ${timeoutMs}ms`,
      };
    }

    const failed = result.code !== 0;
    const status = failed
      ? `exit ${result.code ?? "?"}${result.signal ? ` (${result.signal})` : ""}`
      : "exit 0";

    return {
      content: failed ? `Command failed (${status}).\n\n${body}` : body,
      isError: failed,
      summary: status,
      display: sections.length > 0 ? body : undefined,
    };
  },
};
