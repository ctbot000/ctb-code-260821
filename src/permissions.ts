/**
 * Permission engine.
 *
 * Every tool that can change the world routes through here before it runs.
 * The engine only decides; rendering the prompt is the UI's job (ui/prompt.ts),
 * which keeps this file testable and free of terminal concerns.
 */

export type PermissionMode =
  /** Ask before every mutating action. */
  | "default"
  /** File edits and writes are pre-approved; shell commands still ask. */
  | "acceptEdits"
  /** Nothing asks. Opt-in via --dangerously-skip-permissions. */
  | "yolo";

export type RiskLevel = "low" | "medium" | "high";

export interface PermissionRequest {
  /** Tool that wants to act. */
  tool: string;
  /** One-line description shown in the prompt header, e.g. "Write src/app.ts". */
  title: string;
  /** Optional multi-line body: a diff, a command, a file preview. */
  detail?: string;
  /**
   * Stable key for "don't ask again". Scoped by tool, and for bash by the
   * executable name, so approving `npm test` does not also approve `rm`.
   */
  ruleKey: string;
  /** Human phrasing of what the rule would cover, e.g. "all npm commands". */
  ruleLabel: string;
  risk: RiskLevel;
  /** True when the action touches a path outside the workspace root. */
  outsideWorkspace?: boolean;
}

export type PermissionDecision =
  | { outcome: "allow"; remembered?: boolean }
  | { outcome: "deny"; feedback?: string };

/** Asks the human. Injected so the engine stays UI-agnostic. */
export type PermissionPrompter = (
  request: PermissionRequest,
) => Promise<PermissionDecision>;

export class PermissionEngine {
  private readonly allowed = new Set<string>();
  private prompter: PermissionPrompter | null = null;

  constructor(private mode: PermissionMode = "default") {}

  setPrompter(prompter: PermissionPrompter): void {
    this.prompter = prompter;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  /** Rules remembered so far this session, for `/permissions`. */
  listRules(): string[] {
    return [...this.allowed].sort();
  }

  clearRules(): void {
    this.allowed.clear();
  }

  private autoAllowed(request: PermissionRequest): boolean {
    if (this.mode === "yolo") return true;
    // Never blanket-approve edits outside the workspace, even in acceptEdits.
    if (
      this.mode === "acceptEdits" &&
      !request.outsideWorkspace &&
      (request.tool === "edit" || request.tool === "write")
    ) {
      return true;
    }
    return this.allowed.has(request.ruleKey);
  }

  async request(request: PermissionRequest): Promise<PermissionDecision> {
    if (this.autoAllowed(request)) return { outcome: "allow" };

    if (!this.prompter) {
      return {
        outcome: "deny",
        feedback:
          "No interactive terminal is available to approve this action. Re-run interactively, or start with --dangerously-skip-permissions.",
      };
    }

    const decision = await this.prompter(request);
    if (decision.outcome === "allow" && decision.remembered) {
      this.allowed.add(request.ruleKey);
    }
    return decision;
  }
}

/**
 * Derive the rule key for a shell command: the executable name, so that
 * "don't ask again" covers `npm test` and `npm run build` but not `curl`.
 * Compound commands (pipes, `&&`, `;`, substitutions) get a one-shot key so
 * they can never be blanket-approved.
 */
export function bashRule(command: string): { key: string; label: string } {
  const trimmed = command.trim();
  if (/[|;&><`$(){}]|\n/.test(trimmed)) {
    return { key: `bash:exact:${trimmed}`, label: "this exact command" };
  }
  const [binary] = trimmed.split(/\s+/);
  if (!binary) return { key: `bash:exact:${trimmed}`, label: "this exact command" };
  return { key: `bash:${binary}`, label: `all \`${binary}\` commands` };
}

/** Commands worth flagging even when the user is approving quickly. */
const HIGH_RISK = [
  /\brm\s+-[a-z]*[rf]/,
  /\bgit\s+push\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bcurl\b[^|]*\|\s*(ba)?sh\b/,
  /\bnpm\s+publish\b/,
  /\bsudo\b/,
  /\bchmod\s+777\b/,
  /\bdd\s+if=/,
  /\bmkfs\b/,
  /:\(\)\{.*\};:/,
];

export function bashRisk(command: string): RiskLevel {
  if (HIGH_RISK.some((pattern) => pattern.test(command))) return "high";
  if (/[|;&]|\n/.test(command)) return "medium";
  return "low";
}
