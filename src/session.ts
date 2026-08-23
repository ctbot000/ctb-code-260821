import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_EFFORT,
  SESSIONS_DIR,
  addUsage,
  emptyUsage,
  estimateCost,
  type EffortLevel,
  type Usage,
} from "./config.js";
import type { ProviderConfig } from "./providers/index.js";
import type { Message, Provider, TokenUsage } from "./providers/types.js";
import { textOf } from "./providers/types.js";
import { TodoStore, type Todo } from "./tools/todo.js";

/** Bumped when the on-disk shape changes; older files are simply not loaded. */
const FORMAT_VERSION = 2;

interface PersistedSession {
  version: number;
  id: string;
  createdAt: string;
  updatedAt: string;
  workspaceRoot: string;
  provider: ProviderConfig;
  effort: EffortLevel;
  usage: Usage;
  todos: Todo[];
  messages: Message[];
}

/**
 * One conversation: the history replayed to the provider, the running cost, and
 * the settings a user can change mid-session with slash commands.
 */
export class Session {
  readonly id: string;
  readonly createdAt: Date;
  readonly workspaceRoot: string;

  messages: Message[] = [];
  usage: Usage = emptyUsage();
  todos = new TodoStore();

  /** Provider config as loaded from disk, before CLI overrides are applied. */
  savedProviderConfig: ProviderConfig | null = null;

  private activeProvider: Provider | null = null;
  private effortLevel: EffortLevel = DEFAULT_EFFORT;

  /** Input tokens reported by the most recent response, for the context gauge. */
  lastInputTokens = 0;

  constructor(workspaceRoot: string, id: string = randomUUID(), createdAt = new Date()) {
    this.workspaceRoot = workspaceRoot;
    this.id = id;
    this.createdAt = createdAt;
  }

  get provider(): Provider {
    if (!this.activeProvider) {
      throw new Error("Session has no provider; call setProvider() first.");
    }
    return this.activeProvider;
  }

  setProvider(provider: Provider, config: ProviderConfig): void {
    this.activeProvider = provider;
    this.savedProviderConfig = config;
  }

  get effort(): EffortLevel {
    return this.effortLevel;
  }

  setEffort(level: EffortLevel): void {
    this.effortLevel = level;
  }

  recordUsage(delta: Partial<TokenUsage>): void {
    addUsage(this.usage, delta);
  }

  /** Null when the active model has no per-token price. */
  totalCost(): number | null {
    return estimateCost(this.usage, this.provider.pricing);
  }

  /** Fraction of the context window the last request consumed. */
  contextPressure(): number {
    return this.lastInputTokens / this.provider.contextWindow;
  }

  clear(): void {
    this.messages = [];
    this.todos.clear();
    this.lastInputTokens = 0;
  }

  private file(): string {
    return path.join(SESSIONS_DIR, `${this.id}.json`);
  }

  async save(): Promise<void> {
    if (!this.savedProviderConfig) return;

    const payload: PersistedSession = {
      version: FORMAT_VERSION,
      id: this.id,
      createdAt: this.createdAt.toISOString(),
      updatedAt: new Date().toISOString(),
      workspaceRoot: this.workspaceRoot,
      provider: this.savedProviderConfig,
      effort: this.effortLevel,
      usage: this.usage,
      todos: this.todos.get(),
      messages: this.messages,
    };

    await fs.mkdir(SESSIONS_DIR, { recursive: true });
    // Write-then-rename so an interrupted save cannot corrupt the transcript.
    const tmp = `${this.file()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
    await fs.rename(tmp, this.file());
  }

  static async load(id: string): Promise<Session | null> {
    try {
      const raw = await fs.readFile(path.join(SESSIONS_DIR, `${id}.json`), "utf8");
      const data = JSON.parse(raw) as PersistedSession;
      if (data.version !== FORMAT_VERSION) return null;

      const session = new Session(data.workspaceRoot, data.id, new Date(data.createdAt));
      session.messages = data.messages ?? [];
      session.usage = { ...emptyUsage(), ...data.usage };
      session.savedProviderConfig = data.provider ?? null;
      session.setEffort(data.effort ?? DEFAULT_EFFORT);
      session.todos.set(data.todos ?? []);
      return session;
    } catch {
      return null;
    }
  }

  /** Most recent session for a workspace, for `--continue`. */
  static async mostRecent(workspaceRoot: string): Promise<Session | null> {
    const entries = await Session.list();
    const match = entries.find((entry) => entry.workspaceRoot === workspaceRoot);
    return match ? Session.load(match.id) : null;
  }

  static async list(): Promise<
    Array<{
      id: string;
      updatedAt: Date;
      workspaceRoot: string;
      model: string;
      turns: number;
      preview: string;
    }>
  > {
    let files: string[];
    try {
      files = await fs.readdir(SESSIONS_DIR);
    } catch {
      return [];
    }

    const entries = await Promise.all(
      files
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => {
          try {
            const data = JSON.parse(
              await fs.readFile(path.join(SESSIONS_DIR, name), "utf8"),
            ) as PersistedSession;
            if (data.version !== FORMAT_VERSION) return null;

            const firstUser = data.messages?.find((message) => message.role === "user");
            return {
              id: data.id,
              updatedAt: new Date(data.updatedAt),
              workspaceRoot: data.workspaceRoot,
              model: data.provider?.modelId ?? "unknown",
              turns: data.messages?.length ?? 0,
              preview: textOf(firstUser?.content ?? [])
                .replace(/\s+/g, " ")
                .slice(0, 60),
            };
          } catch {
            return null;
          }
        }),
    );

    return entries
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }
}
