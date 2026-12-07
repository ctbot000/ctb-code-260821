import {
  DEFAULT_MODEL,
  LOCAL_DEFAULTS,
  MODELS,
  MODEL_ALIASES,
} from "../config.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenAIProvider } from "./openai.js";
import type { Provider } from "./types.js";
import { ProviderConfigError } from "./types.js";

export type ProviderKind = "anthropic" | "openai";

export interface ProviderConfig {
  kind: ProviderKind;
  modelId: string;
  /** OpenAI-compatible only: where the server lives. */
  baseUrl?: string;
  apiKey?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface ProviderCliOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

/**
 * Work out which backend to talk to.
 *
 * The rule that matters: naming a base URL selects the OpenAI-compatible
 * backend. That is the whole opt-in for running against a local model - no
 * provider flag needed, nothing about Claude left in the path.
 */
export function resolveProviderConfig(
  cli: ProviderCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): ProviderConfig {
  const baseUrl = cli.baseUrl ?? env["CTB260821_BASE_URL"] ?? undefined;
  const explicitKind = (cli.provider ?? env["CTB260821_PROVIDER"]) as ProviderKind | undefined;

  if (explicitKind && explicitKind !== "anthropic" && explicitKind !== "openai") {
    throw new ProviderConfigError(
      `Unknown provider "${explicitKind}". Use "anthropic" or "openai".`,
    );
  }

  const kind: ProviderKind = explicitKind ?? (baseUrl ? "openai" : "anthropic");
  const model = cli.model ?? env["CTB260821_MODEL"];
  const apiKey = cli.apiKey ?? env["CTB260821_API_KEY"];

  const contextWindow =
    cli.contextWindow ?? numberFromEnv(env["CTB260821_CONTEXT_WINDOW"]) ?? undefined;
  const maxOutputTokens =
    cli.maxOutputTokens ?? numberFromEnv(env["CTB260821_MAX_OUTPUT_TOKENS"]) ?? undefined;

  if (kind === "openai") {
    if (!baseUrl) {
      throw new ProviderConfigError(
        'The "openai" provider needs a server address. Pass --base-url http://host:port/v1 or set CTB260821_BASE_URL.',
      );
    }
    if (!model) {
      throw new ProviderConfigError(
        "No model selected. Pass --model <name> or set CTB260821_MODEL. Run `ctb-260821 --base-url <url> --list-models` to see what the server offers.",
      );
    }
    return { kind, modelId: model, baseUrl: normalizeBaseUrl(baseUrl), apiKey, contextWindow, maxOutputTokens };
  }

  const modelId = model ? (MODEL_ALIASES[model] ?? model) : DEFAULT_MODEL;
  if (!MODELS[modelId]) {
    throw new ProviderConfigError(
      `Unknown Claude model "${model}". Known: ${Object.keys(MODELS).join(", ")}. For a self-hosted model, pass --base-url instead.`,
    );
  }
  return { kind, modelId, apiKey, contextWindow, maxOutputTokens };
}

export function createProvider(config: ProviderConfig): Provider {
  if (config.kind === "openai") {
    return new OpenAIProvider({
      baseUrl: config.baseUrl!,
      modelId: config.modelId,
      apiKey: config.apiKey,
      contextWindow: config.contextWindow ?? LOCAL_DEFAULTS.contextWindow,
      maxOutputTokens: config.maxOutputTokens ?? LOCAL_DEFAULTS.maxOutputTokens,
    });
  }

  const model = MODELS[config.modelId];
  if (!model) {
    throw new ProviderConfigError(`Unknown Claude model "${config.modelId}".`);
  }
  return new AnthropicProvider({
    modelId: model.id,
    label: model.label,
    contextWindow: config.contextWindow ?? model.contextWindow,
    maxOutputTokens: config.maxOutputTokens ?? model.maxOutputTokens,
    pricing: { input: model.inputPrice, output: model.outputPrice },
    apiKey: config.apiKey,
  });
}

/**
 * Ask an OpenAI-compatible server what it can serve. Used by --list-models and
 * to make a bad --model name actionable instead of a bare 404.
 */
export async function listRemoteModels(config: ProviderConfig): Promise<string[]> {
  if (config.kind !== "openai" || !config.baseUrl) return [];
  const probe = new OpenAIProvider({
    baseUrl: config.baseUrl,
    modelId: config.modelId || "probe",
    apiKey: config.apiKey,
    contextWindow: LOCAL_DEFAULTS.contextWindow,
    maxOutputTokens: LOCAL_DEFAULTS.maxOutputTokens,
  });
  return probe.listModels();
}

/** Accept `host:port` and `http://host:port` and land on a usable /v1 root. */
function normalizeBaseUrl(input: string): string {
  let url = input.trim();
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url.replace(/\/+$/, "");
  // Ollama and llama-server both expose the OpenAI surface under /v1.
  if (!/\/v\d+$/.test(url)) url = `${url}/v1`;
  return url;
}

function numberFromEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export type { Provider } from "./types.js";
export { ProviderConfigError } from "./types.js";
export { AnthropicProvider } from "./anthropic.js";
export { OpenAIProvider } from "./openai.js";
