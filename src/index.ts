#!/usr/bin/env node
import Anthropic from "@anthropic-ai/sdk";
import { execFile } from "node:child_process";
import { fstatSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Agent, describeApiError } from "./agent.js";
import { isCommand, runCommand } from "./commands.js";
import { DEFAULT_EFFORT, PRODUCT, VERSION, resolveModel, type EffortLevel } from "./config.js";
import { FileState } from "./fileState.js";
import { PermissionEngine, type PermissionMode } from "./permissions.js";
import { Session } from "./session.js";
import { buildSystemPrompt, loadProjectContext } from "./systemPrompt.js";
import { Terminal } from "./ui/terminal.js";
import { c, style } from "./ui/theme.js";
import { formatTokens } from "./util/text.js";

const execFileAsync = promisify(execFile);

interface CliOptions {
  prompt?: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  resumeId?: string;
  continueLast: boolean;
  cwd: string;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    permissionMode: "default",
    continueLast: false,
    cwd: process.cwd(),
    help: false,
    version: false,
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = () => argv[++i];

    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "-v":
      case "--version":
        options.version = true;
        break;
      case "-p":
      case "--print":
        options.prompt = next() ?? "";
        break;
      case "-m":
      case "--model":
        options.model = next();
        break;
      case "-e":
      case "--effort":
        options.effort = next() as EffortLevel;
        break;
      case "-c":
      case "--continue":
        options.continueLast = true;
        break;
      case "-r":
      case "--resume":
        options.resumeId = next();
        break;
      case "--accept-edits":
        options.permissionMode = "acceptEdits";
        break;
      case "--dangerously-skip-permissions":
        options.permissionMode = "yolo";
        break;
      case "-C":
      case "--cwd":
        options.cwd = path.resolve(next() ?? ".");
        break;
      default:
        if (arg.startsWith("-")) {
          process.stderr.write(`Unknown option: ${arg}\n`);
          process.exit(2);
        }
        positional.push(arg);
    }
  }

  // A bare prompt on the command line runs one-shot, like `ctb "fix the build"`.
  if (!options.prompt && positional.length > 0) options.prompt = positional.join(" ");
  return options;
}

function printHelp(): void {
  process.stdout.write(`${PRODUCT} ${VERSION} - a terminal coding agent

Usage
  ${PRODUCT}                       start an interactive session
  ${PRODUCT} "fix the build"       run one prompt and exit
  ${PRODUCT} -p "..." < file       read extra context from stdin

Options
  -p, --print <prompt>         run a single prompt non-interactively and exit
  -m, --model <name>           opus | sonnet | haiku, or a full model id
  -e, --effort <level>         low | medium | high | xhigh | max (default ${DEFAULT_EFFORT})
  -c, --continue               resume the most recent session in this directory
  -r, --resume <id>            resume a specific session
  -C, --cwd <dir>              use <dir> as the workspace root
      --accept-edits           pre-approve file writes and edits; still asks for shell
      --dangerously-skip-permissions
                               approve everything without asking
  -h, --help                   show this help
  -v, --version                show version

Authentication
  Set ANTHROPIC_API_KEY, or sign in with \`ant auth login\`.
`);
}

async function detectGit(cwd: string): Promise<{ isRepo: boolean; branch?: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeout: 3000,
    });
    return { isRepo: true, branch: stdout.trim() };
  } catch {
    return { isRepo: false };
  }
}

function createClient(ui: Terminal): Anthropic | null {
  try {
    return new Anthropic({ maxRetries: 3 });
  } catch (error) {
    ui.error("Could not create an API client.");
    ui.info(
      "Set ANTHROPIC_API_KEY in your environment, or sign in with `ant auth login`.",
    );
    ui.info(error instanceof Error ? error.message : String(error));
    return null;
  }
}

function banner(ui: Terminal, session: Session, mode: PermissionMode): void {
  ui.blank();
  ui.line(`${c.accent(style.bold(PRODUCT))} ${c.muted(VERSION)}`);
  ui.line(
    c.muted(
      `${session.model.label} · effort ${session.effort} · ${path.basename(
        session.workspaceRoot,
      )}`,
    ),
  );
  if (mode === "yolo") {
    ui.warn("Permission prompts are disabled for this session.");
  } else if (mode === "acceptEdits") {
    ui.info("File edits are pre-approved; shell commands still ask.");
  }
  ui.info("/help for commands, /exit to quit");
  ui.blank();
}

function statusLine(ui: Terminal, session: Session): void {
  const pressure = session.contextPressure();
  const parts = [
    `$${session.totalCost().toFixed(4)}`,
    `${formatTokens(session.lastInputTokens)} ctx`,
  ];
  if (pressure > 0.6) parts.push(`${Math.round(pressure * 100)}% of window`);
  const todos = session.todos.get();
  if (todos.length > 0) parts.push(session.todos.summary());
  ui.line(c.muted(`  ${parts.join("  ·  ")}`));
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) return printHelp();
  if (options.version) {
    process.stdout.write(`${PRODUCT} ${VERSION}\n`);
    return;
  }

  const ui = new Terminal();
  const workspaceRoot = options.cwd;

  try {
    await fs.access(workspaceRoot);
  } catch {
    ui.error(`Workspace directory does not exist: ${workspaceRoot}`);
    process.exitCode = 1;
    return;
  }

  const client = createClient(ui);
  if (!client) {
    process.exitCode = 1;
    return;
  }

  // ------------------------------------------------------------- session

  let session: Session | null = null;
  if (options.resumeId) {
    session = await Session.load(options.resumeId);
    if (!session) {
      ui.error(`No session found with id ${options.resumeId}.`);
      process.exitCode = 1;
      return;
    }
  } else if (options.continueLast) {
    session = await Session.mostRecent(workspaceRoot);
    if (!session) ui.info("No previous session in this directory; starting a new one.");
  }
  session ??= new Session(workspaceRoot);

  if (options.model) {
    const model = resolveModel(options.model);
    if (!model) {
      ui.error(`Unknown model: ${options.model}`);
      process.exitCode = 1;
      return;
    }
    session.setModel(model.id);
  }
  if (options.effort) session.setEffort(options.effort);

  // -------------------------------------------------------------- context

  const git = await detectGit(workspaceRoot);
  const projectContext = await loadProjectContext(workspaceRoot);
  const systemPrompt = buildSystemPrompt(
    {
      workspaceRoot,
      model: session.model.id,
      isGitRepo: git.isRepo,
      gitBranch: git.branch,
      platform: `${process.platform} (${process.arch})`,
    },
    projectContext,
  );

  const permissions = new PermissionEngine(options.permissionMode);
  // Only wire up the interactive prompt when there is a terminal to answer it.
  // Without a TTY the engine denies mutating actions and tells the model why,
  // rather than blocking forever on a read that can never be satisfied.
  if (ui.interactive) {
    permissions.setPrompter((request) => ui.askPermission(request));
  }

  const agent = new Agent({
    client,
    session,
    ui,
    permissions,
    fileState: new FileState(),
    systemPrompt,
  });

  // ------------------------------------------------------------- one-shot

  if (options.prompt !== undefined) {
    const piped = process.stdin.isTTY ? "" : await readStdin();
    const prompt = piped ? `${options.prompt}\n\n${piped}` : options.prompt;
    if (!prompt.trim()) {
      ui.error("Empty prompt.");
      process.exitCode = 1;
      return;
    }

    const outcome = await ui.withInterrupt((signal) => agent.runTurn(prompt, signal));
    await session.save();
    if (outcome.error) {
      ui.error(outcome.error);
      process.exitCode = 1;
    }
    return;
  }

  // ----------------------------------------------------------------- repl

  if (!ui.interactive) {
    ui.error("No TTY available. Use -p \"your prompt\" for non-interactive runs.");
    process.exitCode = 1;
    return;
  }

  await ui.loadHistory();
  ui.start();
  banner(ui, session, options.permissionMode);
  if (projectContext) ui.info(`Loaded project instructions from ${projectContext.filename}`);
  if (session.messages.length > 0) {
    ui.info(`Resumed session ${session.id.slice(0, 8)} (${session.messages.length} messages)`);
  }

  let lastInterruptAt = 0;

  for (;;) {
    const input = await ui.readCommand(`${c.user(style.bold(">"))} `);

    if (input === null) {
      ui.blank();
      break;
    }
    if (input.trim() === "") {
      // Two Ctrl+C presses within two seconds exit.
      const now = Date.now();
      if (now - lastInterruptAt < 2000) break;
      lastInterruptAt = now;
      continue;
    }

    if (isCommand(input)) {
      const result = await runCommand(input, { session, ui, permissions, client });
      if (result.kind === "exit") break;
      if (result.kind !== "prompt") {
        await session.save();
        continue;
      }
      ui.blank();
      const outcome = await ui.withInterrupt((signal) => agent.runTurn(result.text, signal));
      await afterTurn(ui, session, outcome);
      continue;
    }

    ui.blank();
    const outcome = await ui.withInterrupt((signal) => agent.runTurn(input, signal));
    await afterTurn(ui, session, outcome);
  }

  await ui.stop();
  await session.save();
  ui.info(`Session ${session.id.slice(0, 8)} saved. Resume with: ${PRODUCT} --resume ${session.id}`);
}

async function afterTurn(
  ui: Terminal,
  session: Session,
  outcome: { interrupted: boolean; error?: string },
): Promise<void> {
  ui.stopSpinner();
  if (outcome.interrupted) {
    ui.blank();
    ui.warn("Interrupted. Tell it what to do differently.");
  }
  if (outcome.error) {
    ui.blank();
    ui.error(outcome.error);
  }
  ui.blank();
  statusLine(ui, session);
  ui.blank();
  await session.save();
}

/**
 * Read piped input, if there is any.
 *
 * `-p` may run under a parent process that hands us an open stdin pipe it never
 * writes to or closes. Waiting for EOF there hangs forever, so a pipe that has
 * delivered nothing within `idleTimeoutMs` is treated as empty. A plain file
 * redirect (`< file`) always reaches EOF, so it is read without a deadline.
 */
async function readStdin(idleTimeoutMs = 300): Promise<string> {
  let redirectedFromFile = false;
  try {
    redirectedFromFile = fstatSync(0).isFile();
  } catch {
    /* not stat-able; treat as a pipe */
  }

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };

    const onData = (chunk: Buffer | string) => chunks.push(Buffer.from(chunk));

    const timer = redirectedFromFile
      ? null
      : setTimeout(() => {
          if (chunks.length === 0) finish();
        }, idleTimeoutMs);

    process.stdin.on("data", onData);
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

main().catch((error: unknown) => {
  process.stdout.write("\n");
  process.stderr.write(`${PRODUCT}: ${describeApiError(error)}\n`);
  process.exitCode = 1;
});
