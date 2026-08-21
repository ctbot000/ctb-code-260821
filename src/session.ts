import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  MODELS,
  SESSIONS_DIR,
  addUsage,
  emptyUsage,
  estimateCost,
  type EffortLevel,
  type ModelInfo,
  type Usage,
} from "./config.js";
import { TodoStore, type Todo } from "./tools/todo.js";

interface PersistedSession {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  workspaceRoot: string;
  model: string;
  effort: EffortLevel;
  usage: Usage;
  todos: Todo[];
  messages: Anthropic.Beta.BetaMessageParam[];
}

/**
 * Everything that makes up one conversation: the message history the API is
 * replayed with, the running cost, and the settings the user can change with
 * slash commands mid-session.
 */
export class Session {
  readonly id: string;
  readonly createdAt: Date;
  readonly workspaceRoot: string;

  messages: Anthropic.Beta.BetaMessageParam[] = [];
  usage: Usage = emptyUsage();
  todos = new TodoStore();

  private modelId: string = DEFAULT_MODEL;
  private effortLevel: EffortLevel = DEFAULT_EFFORT;

  /** Input tokens reported by the most recent response, for the context gauge. */
  lastInputTokens = 0;

  constructor(workspaceRoot: string, id: string = randomUUID(), createdAt = new Date()) {
    this.workspaceRoot = workspaceRoot;
    this.id = id;
    this.createdAt = createdAt;
  }

  get model(): ModelInfo {
    return MODELS[this.modelId] ?? MODELS[DEFAULT_MODEL]!;
  }

  setModel(id: string): void {
    this.modelId = id;
  }

  get effort(): EffortLevel {
    return this.effortLevel;
  }

  setEffort(level: EffortLevel): void {
    this.effortLevel = level;
  }

  recordUsage(delta: Partial<Usage>): void {
    addUsage(this.usage, delta);
  }

  totalCost(): number {
    return estimateCost(this.usage, this.model);
  }

  /** Fraction of the context window the last request consumed. */
  contextPressure(): number {
    return this.lastInputTokens / this.model.contextWindow;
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
    const payload: PersistedSession = {
      version: 1,
      id: this.id,
      createdAt: this.createdAt.toISOString(),
      updatedAt: new Date().toISOString(),
      workspaceRoot: this.workspaceRoot,
      model: this.modelId,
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
      const session = new Session(data.workspaceRoot, data.id, new Date(data.createdAt));
      session.messages = data.messages ?? [];
      session.usage = { ...emptyUsage(), ...data.usage };
      session.setModel(data.model ?? DEFAULT_MODEL);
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
    Array<{ id: string; updatedAt: Date; workspaceRoot: string; turns: number; preview: string }>
  > {
    let files: string[];
    try {
      files = await fs.readdir(SESSIONS_DIR);
    } catch {
      return [];
    }

    const entries = await Promise.all(
      files
        .filter((f) => f.endsWith(".json"))
        .map(async (f) => {
          try {
            const data = JSON.parse(
              await fs.readFile(path.join(SESSIONS_DIR, f), "utf8"),
            ) as PersistedSession;
            const firstUser = data.messages?.find((m) => m.role === "user");
            const preview =
              typeof firstUser?.content === "string"
                ? firstUser.content
                : (firstUser?.content as Anthropic.Beta.BetaContentBlockParam[] | undefined)?.find(
                    (b): b is Anthropic.Beta.BetaTextBlockParam => b.type === "text",
                  )?.text ?? "";
            return {
              id: data.id,
              updatedAt: new Date(data.updatedAt),
              workspaceRoot: data.workspaceRoot,
              turns: data.messages?.length ?? 0,
              preview: preview.replace(/\s+/g, " ").slice(0, 70),
            };
          } catch {
            return null;
          }
        }),
    );

    return entries
      .filter((e): e is NonNullable<typeof e> => e !== null)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  }
}
