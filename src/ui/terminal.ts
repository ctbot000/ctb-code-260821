import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { HISTORY_FILE } from "../config.js";
import type { PermissionDecision, PermissionRequest } from "../permissions.js";
import { formatDuration } from "../util/text.js";
import { ESC, c, colorEnabled, style } from "./theme.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

interface HistoryCapableInterface extends readline.Interface {
  history?: string[];
}

/**
 * All terminal I/O goes through here: prompts, the spinner, permission dialogs,
 * and interrupt handling. Keeping it in one place means the agent loop never
 * has to think about cursor state, and the loop stays testable by swapping this
 * out.
 */
export class Terminal {
  private history: string[] = [];
  private spinnerTimer: NodeJS.Timeout | null = null;
  private spinnerLabel = "";
  private spinnerStartedAt = 0;
  private spinnerVisible = false;
  private cursorHidden = false;
  private rl: HistoryCapableInterface | null = null;
  private queue: string[] = [];
  private waiter: ((value: string | null) => void) | null = null;
  private closed = false;
  private activeTurn: AbortController | null = null;
  private onKeypress:
    | ((str: string | undefined, key: { name?: string } | undefined) => void)
    | null = null;

  readonly interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;

  // ---------------------------------------------------------------- output

  write(text: string): void {
    this.hideSpinner();
    process.stdout.write(text);
  }

  line(text = ""): void {
    this.write(`${text}\n`);
  }

  blank(): void {
    this.line();
  }

  info(text: string): void {
    this.line(c.muted(text));
  }

  warn(text: string): void {
    this.line(`${c.warn("!")} ${text}`);
  }

  error(text: string): void {
    this.line(`${c.err("x")} ${text}`);
  }

  success(text: string): void {
    this.line(`${c.ok("\u2713")} ${text}`);
  }

  /** Indent a multi-line block under a tool call. */
  block(text: string, indent = "  "): void {
    if (!text.trim()) return;
    this.line(
      text
        .split("\n")
        .map((l) => indent + l)
        .join("\n"),
    );
  }

  // --------------------------------------------------------------- spinner

  startSpinner(label: string): void {
    if (!this.interactive) return;
    this.spinnerLabel = label;
    this.spinnerStartedAt = Date.now();
    if (this.spinnerTimer) return;

    process.stdout.write(ESC.hideCursor);
    this.cursorHidden = true;
    let frame = 0;
    this.spinnerTimer = setInterval(() => {
      const glyph = SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length]!;
      const elapsed = formatDuration(Date.now() - this.spinnerStartedAt);
      process.stdout.write(
        `${ESC.cursorStart}${ESC.clearLine}${c.accent(glyph)} ${this.spinnerLabel} ${c.muted(
          `(${elapsed} - esc to interrupt)`,
        )}`,
      );
      this.spinnerVisible = true;
    }, 90);
  }

  updateSpinner(label: string): void {
    this.spinnerLabel = label;
  }

  private hideSpinner(): void {
    if (this.spinnerVisible) {
      process.stdout.write(`${ESC.cursorStart}${ESC.clearLine}`);
      this.spinnerVisible = false;
    }
  }

  stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    this.hideSpinner();
    if (this.cursorHidden) {
      process.stdout.write(ESC.showCursor);
      this.cursorHidden = false;
    }
  }

  // ----------------------------------------------------------------- input

  /**
   * Open the shared input channel. One readline interface lives for the whole
   * session: lines typed while the agent is working are queued rather than
   * dropped, which is what makes type-ahead and pasted multi-line input work.
   */
  start(): void {
    if (this.rl || !this.interactive) return;

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
      historySize: 200,
    }) as HistoryCapableInterface;

    if (rl.history) rl.history = [...this.history].reverse();

    rl.on("line", (line) => this.deliver(line));
    rl.on("close", () => {
      this.closed = true;
      this.deliver(null);
    });
    rl.on("SIGINT", () => this.onInterruptKey());

    // readline puts the TTY in raw mode, so keypresses arrive here too. Esc is
    // the softer "stop what you are doing" that does not also mean "quit".
    readline.emitKeypressEvents(process.stdin, rl);
    this.onKeypress = (_str, key) => {
      if (key?.name === "escape" && this.activeTurn && !this.activeTurn.signal.aborted) {
        this.activeTurn.abort();
      }
    };
    process.stdin.on("keypress", this.onKeypress);

    this.rl = rl;
  }

  /** Close the input channel and flush history to disk. */
  async stop(): Promise<void> {
    if (this.onKeypress) {
      process.stdin.off("keypress", this.onKeypress);
      this.onKeypress = null;
    }
    if (this.rl) {
      if (this.rl.history) this.history = [...this.rl.history].reverse();
      this.rl.close();
      this.rl = null;
    }
    await this.saveHistory();
  }

  /** Hand a line to whoever is waiting, or queue it for the next reader. */
  private deliver(line: string | null): void {
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(line);
      return;
    }
    if (line !== null) this.queue.push(line);
  }

  private onInterruptKey(): void {
    if (this.activeTurn && !this.activeTurn.signal.aborted) {
      this.activeTurn.abort();
      return;
    }
    // Idle: clear the line and let the caller decide about a second press.
    this.line(c.muted("  (Ctrl+C again to exit)"));
    this.deliver("");
  }

  async loadHistory(): Promise<void> {
    try {
      const raw = await fs.readFile(HISTORY_FILE, "utf8");
      this.history = raw.split("\n").filter(Boolean).slice(-200);
    } catch {
      this.history = [];
    }
  }

  private async saveHistory(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(HISTORY_FILE), { recursive: true });
      await fs.writeFile(HISTORY_FILE, this.history.slice(-200).join("\n"), "utf8");
    } catch {
      /* history is a convenience; never fail the session over it */
    }
  }

  /**
   * Read one line. Returns a queued line immediately if the user typed ahead,
   * null at end of input, and "" when the line was cancelled with Ctrl+C.
   */
  async readCommand(promptText: string): Promise<string | null> {
    this.stopSpinner();

    const queued = this.queue.shift();
    if (queued !== undefined) {
      // Echo it so the transcript shows what is being acted on.
      this.line(`${promptText}${queued}`);
      return queued;
    }
    if (this.closed || !this.rl) return null;

    const rl = this.rl;
    rl.setPrompt(promptText);
    rl.prompt();

    const answer = await new Promise<string | null>((resolve) => {
      this.waiter = resolve;
    });

    const trimmed = answer?.trim();
    if (trimmed) {
      this.history = this.history.filter((h) => h !== trimmed);
      this.history.push(trimmed);
    }
    return answer;
  }

  // ------------------------------------------------------------- interrupt

  /**
   * Run `fn` with an AbortSignal wired to Ctrl+C and Esc. Input typed during
   * the turn keeps flowing into the queue, so nothing the user types is lost.
   */
  async withInterrupt<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.activeTurn = controller;
    try {
      return await fn(controller.signal);
    } finally {
      this.activeTurn = null;
    }
  }

  // ------------------------------------------------------------ permission

  async askPermission(request: PermissionRequest): Promise<PermissionDecision> {
    this.stopSpinner();

    const riskColor =
      request.risk === "high" ? c.err : request.risk === "medium" ? c.warn : c.accent;

    this.blank();
    this.line(`${riskColor("|--")} ${style.bold(request.title)}`);

    if (request.outsideWorkspace) {
      this.line(`${riskColor("|")}  ${c.warn("This path is outside the workspace root.")}`);
    }
    if (request.risk === "high") {
      this.line(
        `${riskColor("|")}  ${c.err("This command looks destructive. Read it carefully.")}`,
      );
    }
    if (request.detail) {
      this.line(`${riskColor("|")}`);
      for (const l of request.detail.split("\n")) {
        this.line(`${riskColor("|")}  ${l}`);
      }
    }
    this.line(`${riskColor("|__")}`);
    this.blank();
    this.line(`  ${c.ok("1")} Yes`);
    this.line(`  ${c.ok("2")} Yes, and don't ask again for ${request.ruleLabel}`);
    this.line(`  ${c.err("3")} No, and tell the agent what to do instead`);
    this.blank();

    const raw = await this.readCommand(`  ${c.accent("choice")} ${style.dim("[1/2/3]")} `);
    const answer = (raw ?? "3").trim();

    if (answer === "1" || answer.toLowerCase() === "y" || answer === "") {
      this.line(c.ok("  -> approved"));
      return { outcome: "allow" };
    }
    if (answer === "2") {
      this.line(c.ok(`  -> approved; won't ask again for ${request.ruleLabel}`));
      return { outcome: "allow", remembered: true };
    }

    const feedback = (
      await this.readCommand(`  ${c.accent("what should it do instead?")} `)
    )?.trim();

    this.line(c.err("  -> declined"));
    return { outcome: "deny", feedback: feedback || undefined };
  }

  // ------------------------------------------------------------------ misc

  rule(): void {
    const width = Math.min(process.stdout.columns ?? 80, 100);
    this.line(c.muted("-".repeat(width)));
  }

  get supportsColor(): boolean {
    return colorEnabled;
  }
}
