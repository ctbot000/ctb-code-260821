import os from "node:os";
import path from "node:path";

/**
 * Static configuration: model catalogue, pricing, limits, and on-disk paths.
 * Runtime-mutable settings live on the Session (see session.ts).
 */

export const PRODUCT = "ctb-code-260821";
/** The executable name, as installed by package.json "bin". */
export const COMMAND = "ctb-260821";
export const VERSION = "0.1.0";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelInfo {
  id: string;
  label: string;
  /** USD per million input tokens. */
  inputPrice: number;
  /** USD per million output tokens. */
  outputPrice: number;
  contextWindow: number;
  /** Max output tokens to request when streaming. */
  maxOutputTokens: number;
}

/**
 * Prices are Anthropic first-party API rates. Cache writes bill at ~1.25x the
 * input rate and cache reads at ~0.1x, applied in `estimateCost`.
 */
export const MODELS: Record<string, ModelInfo> = {
  "claude-opus-5": {
    id: "claude-opus-5",
    label: "Opus 5",
    inputPrice: 5,
    outputPrice: 25,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
  },
  "claude-sonnet-5": {
    id: "claude-sonnet-5",
    label: "Sonnet 5",
    inputPrice: 3,
    outputPrice: 15,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
  },
  "claude-haiku-4-5": {
    id: "claude-haiku-4-5",
    label: "Haiku 4.5",
    inputPrice: 1,
    outputPrice: 5,
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
  },
};

export const DEFAULT_MODEL = "claude-opus-5";
export const DEFAULT_EFFORT: EffortLevel = "xhigh";

/**
 * Defaults for a self-hosted model, where nothing advertises its own limits.
 * Both are overridable; the context window matters because it drives the
 * pressure gauge and the auto-compaction threshold.
 */
export const LOCAL_DEFAULTS = {
  contextWindow: 32_768,
  maxOutputTokens: 8_192,
} as const;

/** Friendly aliases accepted by `--model` and `/model`. */
export const MODEL_ALIASES: Record<string, string> = {
  opus: "claude-opus-5",
  "opus-5": "claude-opus-5",
  sonnet: "claude-sonnet-5",
  "sonnet-5": "claude-sonnet-5",
  haiku: "claude-haiku-4-5",
  "haiku-4-5": "claude-haiku-4-5",
};

export function resolveModel(nameOrAlias: string): ModelInfo | undefined {
  const id = MODEL_ALIASES[nameOrAlias] ?? nameOrAlias;
  return MODELS[id];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
}

export function addUsage(target: Usage, delta: Partial<Usage>): void {
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.cacheWriteTokens += delta.cacheWriteTokens ?? 0;
  target.cacheReadTokens += delta.cacheReadTokens ?? 0;
}

/** Returns null when the model has no per-token price, e.g. a local one. */
export function estimateCost(
  usage: Usage,
  pricing: { input: number; output: number } | null,
): number | null {
  if (!pricing) return null;
  const perToken = (pricePerMillion: number) => pricePerMillion / 1_000_000;
  return (
    usage.inputTokens * perToken(pricing.input) +
    usage.cacheWriteTokens * perToken(pricing.input) * 1.25 +
    usage.cacheReadTokens * perToken(pricing.input) * 0.1 +
    usage.outputTokens * perToken(pricing.output)
  );
}

/** Limits that keep any single tool result from swamping the context window. */
export const LIMITS = {
  /** Max characters returned by the read tool in one call. */
  readMaxChars: 100_000,
  /** Max lines returned by the read tool when no explicit range is given. */
  readMaxLines: 2_000,
  /** Max characters of combined stdout+stderr returned by bash. */
  bashMaxChars: 30_000,
  /** Default bash timeout in milliseconds. */
  bashTimeoutMs: 120_000,
  /** Hard ceiling a caller may request for a bash timeout. */
  bashMaxTimeoutMs: 600_000,
  /** Max matches returned by grep. */
  grepMaxMatches: 200,
  /** Max paths returned by glob. */
  globMaxResults: 500,
  /** Max file size the read tool will open, in bytes. */
  readMaxFileBytes: 10 * 1024 * 1024,
  /** Consecutive assistant turns with tool calls before the loop bails out. */
  maxIterations: 100,
  /** Fraction of the context window at which auto-compaction kicks in. */
  compactionTriggerRatio: 0.75,
} as const;

/** Directories the agent never walks during glob/grep. */
export const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".gradle",
  ".idea",
  ".cache",
  "coverage",
  ".DS_Store",
]);

/** Files the agent reads for project-specific instructions, in priority order. */
export const CONTEXT_FILENAMES = ["CTB-260821.md", "AGENTS.md", "CLAUDE.md"];

export const CONFIG_DIR = path.join(os.homedir(), `.${PRODUCT}`);
export const SESSIONS_DIR = path.join(CONFIG_DIR, "sessions");
export const SETTINGS_FILE = path.join(CONFIG_DIR, "settings.json");
export const HISTORY_FILE = path.join(CONFIG_DIR, "history");
