import { GoogleGenAI } from "@google/genai";
import { toProviderJsonSchema } from "./schema.ts";
import type { JsonRequest, LlmProvider } from "./types.ts";

/**
 * Gemini via the official @google/genai SDK on the AI Studio free tier, with a JSON response
 * schema. The free-tier lineup changes often, so the default is the `gemini-flash-latest`
 * alias (override with GEMINI_MODEL). Free-tier prompts may be used by Google: test data only.
 */
export class GeminiProvider implements LlmProvider {
  readonly name = "gemini" as const;
  readonly model: string;
  #client: GoogleGenAI | undefined;

  constructor(model = process.env.GEMINI_MODEL || "gemini-flash-latest") {
    this.model = model;
  }

  available(): boolean {
    return Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  }

  async generateJson<T>(req: JsonRequest<T>): Promise<unknown> {
    this.#client ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY });
    const response = await this.#client.models.generateContent({
      model: this.model,
      contents: req.user,
      config: {
        systemInstruction: req.system,
        responseMimeType: "application/json",
        responseJsonSchema: toProviderJsonSchema(req.schema),
      },
    });
    const text = response.text;
    if (!text) throw new Error(`empty response (${response.candidates?.[0]?.finishReason ?? "no candidate"})`);
    return JSON.parse(text);
  }
}
