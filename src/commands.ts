import { COMMAND, MODELS, PRODUCT, VERSION, type EffortLevel } from "./config.js";
import type { PermissionEngine, PermissionMode } from "./permissions.js";
import { createProvider, listRemoteModels } from "./providers/index.js";
import { textOf } from "./providers/types.js";
import type { Session } from "./session.js";
import { TOOLS } from "./tools/index.js";
import { c, style } from "./ui/theme.js";
import type { Terminal } from "./ui/terminal.js";
import { formatTokens } from "./util/text.js";

export interface CommandContext {
  session: Session;
  ui: Terminal;
  permissions: PermissionEngine;
}

export type CommandResult =
  | { kind: "handled" }
  | { kind: "exit" }
  /** Feed this text to the model as if the user had typed it. */
  | { kind: "prompt"; text: string };

interface Command {
  name: string;
  args?: string;
  summary: string;
  run(args: string, ctx: CommandContext): Promise<CommandResult>;
}

const EFFORT_LEVELS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

const COMMANDS: Command[] = [
  {
    name: "help",
    summary: "Show this list",
    async run(_args, { ui }) {
      ui.blank();
      ui.line(style.bold("Commands"));
      const labels = COMMANDS.map(
        (command) => `/${command.name}${command.args ? " " + command.args : ""}`,
      );
      const width = Math.max(...labels.map((label) => label.length));
      COMMANDS.forEach((command, index) => {
        ui.line(`  ${c.accent(labels[index]!.padEnd(width))}  ${command.summary}`);
      });
      ui.blank();
      ui.line(style.bold("Keys"));
      ui.line(`  ${c.accent("esc / ctrl+c".padEnd(width))}  interrupt the current turn`);
      ui.line(`  ${c.accent("ctrl+d".padEnd(width))}  exit`);
      ui.line(`  ${c.accent("up / down".padEnd(width))}  previous prompts`);
      ui.blank();
      return { kind: "handled" };
    },
  },
  {
    name: "clear",
    summary: "Start a fresh conversation, keeping the session file",
    async run(_args, { session, ui }) {
      session.clear();
      ui.success("Conversation cleared.");
      return { kind: "handled" };
    },
  },
  {
    name: "compact",
    args: "[focus]",
    summary: "Summarize the conversation so far and continue from the summary",
    async run(args, ctx) {
      await compact(args.trim(), ctx);
      return { kind: "handled" };
    },
  },
  {
    name: "model",
    args: "[name]",
    summary: "Show or switch the model",
    async run(args, { session, ui }) {
      const config = session.savedProviderConfig;
      const wanted = args.trim();

      if (!wanted) {
        ui.line(`Model: ${style.bold(session.provider.label)} ${c.muted(`(${session.provider.modelId})`)}`);
        if (config?.kind === "openai") {
          const available = await listRemoteModels(config);
          ui.info(
            available.length
              ? `Available on ${config.baseUrl}: ${available.join(", ")}`
              : `Server at ${config.baseUrl} did not list any models.`,
          );
        } else {
          ui.info(`Available: ${Object.keys(MODELS).join(", ")}`);
        }
        return { kind: "handled" };
      }

      if (!config) {
        ui.error("No provider configuration to change.");
        return { kind: "handled" };
      }

      try {
        const next = { ...config, modelId: wanted };
        session.setProvider(createProvider(next), next);
      } catch (error) {
        ui.error(error instanceof Error ? error.message : String(error));
        return { kind: "handled" };
      }

      ui.success(`Model set to ${session.provider.label}.`);
      ui.info("Switching models invalidates any prompt cache; the next turn costs more.");
      return { kind: "handled" };
    },
  },
  {
    name: "provider",
    summary: "Show which backend this session talks to",
    async run(_args, { session, ui }) {
      const config = session.savedProviderConfig;
      ui.blank();
      ui.line(`  backend   ${style.bold(session.provider.kind)}`);
      ui.line(`  model     ${session.provider.modelId}`);
      if (config?.baseUrl) ui.line(`  endpoint  ${config.baseUrl}`);
      ui.line(`  context   ${session.provider.contextWindow.toLocaleString()} tokens`);
      ui.line(
        `  pricing   ${
          session.provider.pricing
            ? `$${session.provider.pricing.input}/$${session.provider.pricing.output} per Mtok`
            : "local (no per-token cost)"
        }`,
      );
      ui.blank();
      return { kind: "handled" };
    },
  },
  {
    name: "effort",
    args: "[level]",
    summary: "Show or set reasoning effort (low..max)",
    async run(args, { session, ui }) {
      const wanted = args.trim().toLowerCase();
      if (!wanted) {
        ui.line(`Effort: ${style.bold(session.effort)} ${c.muted(`(${EFFORT_LEVELS.join(", ")})`)}`);
        return { kind: "handled" };
      }
      if (!EFFORT_LEVELS.includes(wanted as EffortLevel)) {
        ui.error(`Unknown effort "${wanted}". Try: ${EFFORT_LEVELS.join(", ")}`);
        return { kind: "handled" };
      }
      session.setEffort(wanted as EffortLevel);
      ui.success(`Effort set to ${wanted}.`);
      return { kind: "handled" };
    },
  },
  {
    name: "cost",
    summary: "Token usage and estimated spend for this session",
    async run(_args, { session, ui }) {
      const u = session.usage;
      const pressure = session.contextPressure();
      ui.blank();
      ui.line(style.bold("Session usage"));
      ui.line(`  input          ${formatTokens(u.inputTokens).padStart(8)}`);
      ui.line(`  output         ${formatTokens(u.outputTokens).padStart(8)}`);
      ui.line(`  cache write    ${formatTokens(u.cacheWriteTokens).padStart(8)}`);
      ui.line(`  cache read     ${formatTokens(u.cacheReadTokens).padStart(8)}`);
      const cost = session.totalCost();
      ui.line(
        `  ${style.bold("estimated cost")} ${style.bold(
          (cost === null ? "local" : "$" + cost.toFixed(4)).padStart(8),
        )}`,
      );
      ui.line(
        `  context        ${formatTokens(session.lastInputTokens).padStart(8)} of ${formatTokens(
          session.provider.contextWindow,
        )} (${Math.round(pressure * 100)}%)`,
      );
      if (cost !== null) {
        ui.info("  Estimates use public list prices and may not match your bill.");
      }
      ui.blank();
      return { kind: "handled" };
    },
  },
  {
    name: "tools",
    summary: "List the tools the model can call",
    async run(_args, { ui }) {
      ui.blank();
      for (const tool of TOOLS) {
        const kind = tool.readOnly ? c.ok("read-only") : c.warn("mutating");
        const firstLine = tool.description.split("\n")[0] ?? "";
        ui.line(`  ${c.accent(tool.name.padEnd(12))} ${kind.padEnd(20)} ${c.muted(firstLine)}`);
      }
      ui.blank();
      return { kind: "handled" };
    },
  },
  {
    name: "permissions",
    args: "[default|acceptEdits|yolo]",
    summary: "Show or change how approvals work",
    async run(args, { permissions, ui }) {
      const wanted = args.trim();
      if (!wanted) {
        ui.line(`Mode: ${style.bold(permissions.getMode())}`);
        const rules = permissions.listRules();
        ui.line(
          rules.length
            ? `Remembered this session:\n${rules.map((r) => "  " + r).join("\n")}`
            : c.muted("No blanket approvals remembered."),
        );
        return { kind: "handled" };
      }
      if (wanted === "reset") {
        permissions.clearRules();
        ui.success("Cleared remembered approvals.");
        return { kind: "handled" };
      }
      if (wanted !== "default" && wanted !== "acceptEdits" && wanted !== "yolo") {
        ui.error("Modes: default, acceptEdits, yolo (or `reset` to forget approvals).");
        return { kind: "handled" };
      }
      permissions.setMode(wanted as PermissionMode);
      ui.success(`Permission mode set to ${wanted}.`);
      if (wanted === "yolo") ui.warn("Nothing will ask for approval in this session.");
      return { kind: "handled" };
    },
  },
  {
    name: "todos",
    summary: "Show the current task list",
    async run(_args, { session, ui }) {
      ui.blank();
      ui.line(session.todos.render());
      ui.blank();
      return { kind: "handled" };
    },
  },
  {
    name: "sessions",
    summary: "List saved sessions",
    async run(_args, { ui, session }) {
      const { Session } = await import("./session.js");
      const entries = await Session.list();
      if (entries.length === 0) {
        ui.info("No saved sessions.");
        return { kind: "handled" };
      }
      ui.blank();
      for (const entry of entries.slice(0, 15)) {
        const marker = entry.id === session.id ? c.ok("*") : " ";
        ui.line(
          `${marker} ${c.accent(entry.id.slice(0, 8))} ${c.muted(
            entry.updatedAt.toISOString().slice(0, 16).replace("T", " "),
          )}  ${entry.preview || c.muted("(empty)")}`,
        );
      }
      ui.info(`\nResume with: ${COMMAND} --resume <id>`);
      ui.blank();
      return { kind: "handled" };
    },
  },
  {
    name: "init",
    summary: "Write a CTB-260821.md describing this project for future sessions",
    async run() {
      return {
        kind: "prompt",
        text: `Create a CTB-260821.md file at the workspace root that documents this project for a future coding agent session.

Investigate the repository first - build files, scripts, source layout, tests, and any existing README or contributor docs. Then write a concise file covering:

- What this project is, in a sentence or two
- The commands that matter: build, test, lint, typecheck, run - taken from the project's own config, not guessed
- How the code is organized, and where the important entry points are
- Conventions a newcomer would otherwise get wrong: style, patterns, testing approach

Keep it short and specific. Do not pad it with generic advice, and do not restate what is obvious from a directory listing. If a CTB-260821.md already exists, improve it rather than replacing it wholesale.`,
      };
    },
  },
  {
    name: "version",
    summary: "Show version information",
    async run(_args, { ui, session }) {
      ui.line(`${PRODUCT} ${VERSION}  ${c.muted(`node ${process.version}`)}`);
      ui.line(c.muted(`${session.provider.kind}: ${session.provider.modelId}, effort ${session.effort}`));
      return { kind: "handled" };
    },
  },
  {
    name: "exit",
    summary: "Exit",
    async run() {
      return { kind: "exit" };
    },
  },
];

const ALIASES: Record<string, string> = { quit: "exit", q: "exit", "?": "help", h: "help" };

export function isCommand(input: string): boolean {
  return input.trimStart().startsWith("/");
}

export async function runCommand(
  input: string,
  ctx: CommandContext,
): Promise<CommandResult> {
  const trimmed = input.trim().slice(1);
  const spaceAt = trimmed.indexOf(" ");
  const rawName = (spaceAt === -1 ? trimmed : trimmed.slice(0, spaceAt)).toLowerCase();
  const args = spaceAt === -1 ? "" : trimmed.slice(spaceAt + 1);
  const name = ALIASES[rawName] ?? rawName;

  const command = COMMANDS.find((entry) => entry.name === name);
  if (!command) {
    ctx.ui.error(`Unknown command /${rawName}. Try /help.`);
    return { kind: "handled" };
  }
  return command.run(args, ctx);
}

/**
 * Client-side compaction: ask the model for a handoff summary and restart the
 * history from it. Works on every backend, unlike the server-side compaction
 * the Claude provider enables automatically.
 */
async function compact(focus: string, { session, ui }: CommandContext): Promise<void> {
  if (session.messages.length === 0) {
    ui.info("Nothing to compact.");
    return;
  }

  const controller = new AbortController();
  ui.startSpinner("compacting conversation");

  try {
    const result = await session.provider.complete(
      {
        system:
          "You summarize an in-progress coding session so another agent can pick it up cold.",
        messages: [
          ...session.messages,
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Summarize this session so it can continue in a fresh context window.

Write it for the agent that picks this up, not for a human reader. Cover, in this order:
1. What the user asked for, including any constraints or preferences they stated
2. What has been done so far, with the specific files and functions touched
3. What is still outstanding, and what the immediate next step is
4. Anything learned that is not obvious from the code - failed approaches, project conventions, commands that work

Be specific: name files and symbols. Do not include the full text of files.${
                  focus ? `\n\nFocus the summary on: ${focus}` : ""
                }`,
              },
            ],
          },
        ],
        tools: [],
        maxTokens: Math.min(8000, session.provider.maxOutputTokens),
        effort: session.effort,
        signal: controller.signal,
      },
      { onText: () => {}, onThinking: () => {}, onBlockEnd: () => {} },
    );

    const summary = textOf(result.content).trim();
    ui.stopSpinner();

    if (!summary) {
      ui.error("Compaction produced no summary; keeping the full history.");
      return;
    }

    session.recordUsage(result.usage);
    const before = session.messages.length;
    session.messages = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `[Summary of the earlier part of this session]\n\n${summary}\n\n[End of summary. Continue from here.]`,
          },
        ],
      },
    ];

    ui.success(`Compacted ${before} messages into a summary.`);
  } catch (error) {
    ui.stopSpinner();
    ui.error(`Compaction failed: ${session.provider.describeError(error)}`);
  }
}
