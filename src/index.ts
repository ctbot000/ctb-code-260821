#!/usr/bin/env node
import { execFile } from "node:child_process";
import { fstatSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Agent } from "./agent.js";
import { isCommand, runCommand } from "./commands.js";
import { COMMAND, DEFAULT_EFFORT, MODELS, PRODUCT, VERSION, type EffortLevel } from "./config.js";
import { FileState } from "./fileState.js";
import { PermissionEngine, type PermissionMode } from "./permissions.js";
import {
  createProvider,
  listRemoteModels,
  resolveProviderConfig,
  type ProviderConfig,
} from "./providers/index.js";
import { ProviderConfigError } from "./providers/types.js";
import { Session } from "./session.js";
import { buildSystemPrompt, loadProjectContext } from "./systemPrompt.js";
import { Terminal } from "./ui/terminal.js";
import { c, style } from "./ui/theme.js";
import { formatTokens } from "./util/text.js";

const execFileAsync = promisify(execFile);

interface CliOptions {
  prompt?: string;
  model?: string;
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  listModels: boolean;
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
    listModels: false,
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
      case "--provider":
        options.provider = next();
        break;
      case "-u":
      case "--base-url":
        options.baseUrl = next();
        break;
      case "--api-key":
        options.apiKey = next();
        break;
      case "--context-window":
        options.contextWindow = Number(next());
        break;
      case "--max-output-tokens":
        options.maxOutputTokens = Number(next());
        break;
      case "--list-models":
        options.listModels = true;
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

  // A bare prompt on the command line runs one-shot, like `ctb-260821 "fix the build"`.
  if (!options.prompt && positional.length > 0) options.prompt = positional.join(" ");
  return options;
}

function printHelp(): void {
  process.stdout.write(`${PRODUCT} ${VERSION} - a terminal coding agent

Usage
  ${COMMAND}                       start an interactive session
  ${COMMAND} "fix the build"       run one prompt and exit
  ${COMMAND} -p "..." < file       read extra context from stdin

Model options
  -m, --model <name>           model to use. For Claude: opus | sonnet | haiku.
                               For a self-hosted server: the id it advertises
  -u, --base-url <url>         OpenAI-compatible server, e.g.
                               http://mac.local:11434/v1. Setting this switches
                               the backend away from the Claude API entirely
      --provider <name>        force "anthropic" or "openai" (inferred otherwise)
      --api-key <key>          bearer token, if your server wants one
      --context-window <n>     context size of a self-hosted model (default 32768)
      --max-output-tokens <n>  output cap for a self-hosted model (default 8192)
      --list-models            ask the server what it can serve, then exit
  -e, --effort <level>         low | medium | high | xhigh | max (default ${DEFAULT_EFFORT}).
                               Claude only; other backends ignore it

Session options
  -p, --print <prompt>         run a single prompt non-interactively and exit
  -c, --continue               resume the most recent session in this directory
  -r, --resume <id>            resume a specific session
  -C, --cwd <dir>              use <dir> as the workspace root
      --accept-edits           pre-approve file writes and edits; still asks for shell
      --dangerously-skip-permissions
                               approve everything without asking
  -h, --help                   show this help
  -v, --version                show version

Environment
  CTB260821_BASE_URL, CTB260821_MODEL, CTB260821_API_KEY, CTB260821_PROVIDER,
  CTB260821_CONTEXT_WINDOW, CTB260821_MAX_OUTPUT_TOKENS
  ANTHROPIC_API_KEY            used only by the Claude backend

Examples
  ${COMMAND}                                       Claude (needs ANTHROPIC_API_KEY)
  ${COMMAND} -u mac.local:11434 -m qwen3-coder:30b  a model on another machine
  CTB260821_BASE_URL=mac.local:11434 CTB260821_MODEL=... ${COMMAND}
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

function banner(ui: Terminal, session: Session, mode: PermissionMode): void {
  ui.blank();
  ui.line(`${c.accent(style.bold(PRODUCT))} ${c.muted(VERSION)}`);
  ui.line(
    c.muted(
      `${session.provider.label}${
        session.provider.kind === "anthropic" ? ` · effort ${session.effort}` : ""
      } · ${path.basename(session.workspaceRoot)}`,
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
  const cost = session.totalCost();
  const parts = [
    ...(cost === null ? [] : [`$${cost.toFixed(4)}`]),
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

  // ------------------------------------------------------------ provider

  const cliProvider = {
    provider: options.provider,
    model: options.model,
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    contextWindow: options.contextWindow,
    maxOutputTokens: options.maxOutputTokens,
  };

  if (options.listModels) {
    return listModelsAndExit(ui, cliProvider);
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

  // A resumed session remembers which backend it used. Explicit flags win, so
  // the same conversation can be moved between Claude and a local model.
  let providerConfig: ProviderConfig;
  try {
    const hasOverride =
      cliProvider.provider !== undefined ||
      cliProvider.model !== undefined ||
      cliProvider.baseUrl !== undefined;
    providerConfig =
      !hasOverride && session.savedProviderConfig
        ? session.savedProviderConfig
        : resolveProviderConfig(cliProvider);
    session.setProvider(createProvider(providerConfig), providerConfig);
  } catch (error) {
    if (error instanceof ProviderConfigError) {
      ui.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  if (options.effort) session.setEffort(options.effort);

  // -------------------------------------------------------------- context

  const git = await detectGit(workspaceRoot);
  const projectContext = await loadProjectContext(workspaceRoot);
  const systemPrompt = buildSystemPrompt(
    {
      workspaceRoot,
      model: session.provider.modelId,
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
      const result = await runCommand(input, { session, ui, permissions });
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
  ui.info(`Session ${session.id.slice(0, 8)} saved. Resume with: ${COMMAND} --resume ${session.id}`);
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
/** `--list-models`: ask the configured server what it can serve. */
async function listModelsAndExit(
  ui: Terminal,
  cliProvider: Parameters<typeof resolveProviderConfig>[0],
): Promise<void> {
  let config: ProviderConfig;
  try {
    config = resolveProviderConfig({ ...cliProvider, model: cliProvider.model ?? "probe" });
  } catch (error) {
    ui.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  if (config.kind !== "openai") {
    ui.line(Object.keys(MODELS).join("\n"));
    return;
  }

  const models = await listRemoteModels(config);
  if (models.length === 0) {
    ui.error(`No models reported by ${config.baseUrl}.`);
    ui.info("Check that the server is running and that the URL ends in /v1.");
    process.exitCode = 1;
    return;
  }
  ui.line(models.join("\n"));
}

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
  process.stderr.write(
    `${PRODUCT}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
