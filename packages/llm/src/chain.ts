import { AnthropicProvider } from "./anthropic.ts";
import { GeminiProvider } from "./gemini.ts";
import { OpenRouterProvider } from "./openrouter.ts";
import type { JsonRequest, JsonResult, LlmProvider, ProviderName } from "./types.ts";

const FACTORIES: Record<ProviderName, () => LlmProvider> = {
  anthropic: () => new AnthropicProvider(),
  openrouter: () => new OpenRouterProvider(),
  gemini: () => new GeminiProvider(),
};

const KEY_HINT: Record<ProviderName, string> = {
  anthropic: "set ANTHROPIC_API_KEY or run `ant auth login`",
  openrouter: "set OPENROUTER_API_KEY",
  gemini: "set GEMINI_API_KEY",
};

/**
 * The one provider selected by LLM_PROVIDER (anthropic | openrouter | gemini; default anthropic).
 * There is deliberately no automatic fallback: a misconfigured or failing provider is an error.
 */
export function providerFromEnv(name = process.env.LLM_PROVIDER || "anthropic"): LlmProvider {
  const key = name.trim().toLowerCase() as ProviderName;
  const make = FACTORIES[key];
  if (!make) throw new Error(`unknown LLM_PROVIDER "${name}" (use anthropic, openrouter or gemini)`);
  const provider = make();
  if (!provider.available()) throw new Error(`LLM_PROVIDER=${key} is not configured: ${KEY_HINT[key]}`);
  return provider;
}

export class LlmError extends Error {
  constructor(
    readonly provider: ProviderName,
    readonly model: string,
    message: string,
  ) {
    super(`${provider}/${model}: ${message}`);
  }
}

/** Ask the provider for JSON matching `schema`; anything else is an LlmError. */
export async function generateJson<T>(provider: LlmProvider, req: JsonRequest<T>): Promise<JsonResult<T>> {
  const t0 = Date.now();
  let raw: unknown;
  try {
    raw = await provider.generateJson(req);
  } catch (err) {
    throw new LlmError(provider.name, provider.model, err instanceof Error ? err.message : String(err));
  }
  const parsed = req.schema.safeParse(raw);
  if (!parsed.success) {
    throw new LlmError(provider.name, provider.model, `schema mismatch: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  return { value: parsed.data, provider: provider.name, model: provider.model, ms: Date.now() - t0 };
}
