import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { JsonRequest, LlmProvider } from "./types.ts";

/** Claude via the official SDK with structured outputs (schema-shaped JSON guaranteed). */
export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic" as const;
  readonly model: string;
  #client: Anthropic | undefined;

  constructor(model = process.env.ANTHROPIC_MODEL || "claude-opus-5-5") {
    this.model = model;
  }

  /** A key, a token, or an `ant auth login` profile in the config directory the SDK itself reads. */
  available(): boolean {
    const env = process.env;
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE) return true;
    const dir = env.ANTHROPIC_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "anthropic") : join(homedir(), ".config", "anthropic"));
    return existsSync(join(dir, "active_config")) || existsSync(join(dir, "configs"));
  }

  async generateJson<T>(req: JsonRequest<T>): Promise<unknown> {
    this.#client ??= new Anthropic();
    const response = await this.#client.messages.parse({
      model: this.model,
      max_tokens: 16_000,
      system: req.system,
      messages: [{ role: "user", content: req.user }],
      output_config: { effort: req.effort ?? "medium", format: zodOutputFormat(req.schema) },
    });
    if (response.stop_reason === "refusal") {
      throw new Error(`refused (${response.stop_details?.category ?? "no category"})`);
    }
    if (response.stop_reason === "max_tokens") throw new Error("hit max_tokens before finishing JSON");
    if (response.parsed_output == null) throw new Error("no parsed output");
    return response.parsed_output;
  }
}
