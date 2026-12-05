import { describe, expect, it } from "vitest";
import { z } from "zod";
import { generateJson, LlmError, providerFromEnv, toProviderJsonSchema, type LlmProvider } from "../src/index.ts";

const Schema = z.object({ a: z.string(), n: z.object({ b: z.number() }) });

// A stand-in provider for unit-testing validation only; production always calls a real API.
function stub(out: () => unknown): LlmProvider {
  return { name: "gemini", model: "stub", available: () => true, generateJson: async () => out() };
}

describe("generateJson", () => {
  it("returns schema-valid output with provenance", async () => {
    const r = await generateJson(stub(() => ({ a: "ok", n: { b: 2 } })), { task: "t", system: "s", user: "u", schema: Schema });
    expect(r.value.n.b).toBe(2);
    expect(r.provider).toBe("gemini");
  });
  it("rejects schema mismatches and provider errors loudly", async () => {
    const req = { task: "t", system: "s", user: "u", schema: Schema };
    await expect(generateJson(stub(() => ({ a: 1 })), req)).rejects.toBeInstanceOf(LlmError);
    await expect(generateJson(stub(() => { throw new Error("boom"); }), req)).rejects.toThrow(/gemini\/stub: boom/);
  });
});

describe("providerFromEnv", () => {
  it("refuses an unconfigured or unknown provider instead of silently switching", () => {
    const saved = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    expect(() => providerFromEnv("openrouter")).toThrow(/OPENROUTER_API_KEY/);
    expect(() => providerFromEnv("gpt")).toThrow(/unknown LLM_PROVIDER/);
    if (saved) process.env.OPENROUTER_API_KEY = saved;
  });
});

describe("toProviderJsonSchema", () => {
  it("closes objects and requires every key", () => {
    const js = toProviderJsonSchema(Schema) as any;
    expect(js.$schema).toBeUndefined();
    expect(js.additionalProperties).toBe(false);
    expect(js.required).toEqual(["a", "n"]);
    expect(js.properties.n.additionalProperties).toBe(false);
  });
});
