import { toProviderJsonSchema } from "./schema.ts";
import type { JsonRequest, LlmProvider } from "./types.ts";

/**
 * A pinned free model through OpenRouter's OpenAI-compatible endpoint, with strict
 * structured outputs. `require_parameters` keeps OpenRouter from routing to an endpoint
 * that would ignore the schema. Free endpoints may log prompts: use test invoices only.
 */
export class OpenRouterProvider implements LlmProvider {
  readonly name = "openrouter" as const;
  readonly model: string;

  constructor(model = process.env.OPENROUTER_MODEL || "nvidia/nemotron-3.5-super-vl:free") {
    this.model = model;
  }

  available(): boolean {
    return Boolean(process.env.OPENROUTER_API_KEY);
  }

  async generateJson<T>(req: JsonRequest<T>): Promise<unknown> {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "X-Title": "YourFlow",
      },
      body: JSON.stringify({
        model: this.model,
        provider: { require_parameters: true },
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: req.task, strict: true, schema: toProviderJsonSchema(req.schema) },
        },
      }),
      signal: AbortSignal.timeout(90_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      error?: { message?: string };
      choices?: { message?: { content?: string | null } }[];
    };
    if (!res.ok || body.error) throw new Error(`HTTP ${res.status}: ${body.error?.message ?? "request failed"}`);
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error("empty completion");
    return JSON.parse(content);
  }
}
