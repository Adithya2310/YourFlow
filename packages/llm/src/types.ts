import type { z } from "zod";

export type ProviderName = "anthropic" | "openrouter" | "gemini";

export interface JsonRequest<T> {
  /** Short snake_case task name; used as the JSON schema name and in audit logs. */
  task: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  /** Reasoning depth hint. Only Anthropic uses it today. */
  effort?: "low" | "medium" | "high";
}

export interface LlmProvider {
  readonly name: ProviderName;
  readonly model: string;
  /** True when credentials are configured. */
  available(): boolean;
  /** Returns the parsed JSON; generateJson validates it against the zod schema. */
  generateJson<T>(req: JsonRequest<T>): Promise<unknown>;
}

export interface JsonResult<T> {
  value: T;
  provider: ProviderName;
  model: string;
  ms: number;
}
