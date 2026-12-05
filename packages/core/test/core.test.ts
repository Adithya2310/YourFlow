import { describe, expect, it } from "vitest";
import { addBps, canonicalJson, formatUnits, parseUnits, subBps } from "../src/index.ts";

describe("money", () => {
  it("parses and formats USDC minor units", () => {
    expect(parseUnits("500", 6)).toBe(500_000_000n);
    expect(parseUnits("1,234.5", 6)).toBe(1_234_500_000n);
    expect(parseUnits("80.000000", 6)).toBe(80_000_000n);
    expect(formatUnits(420_000_000n, 6)).toBe("420");
    expect(formatUnits(80_123_400n, 6)).toBe("80.1234");
  });
  it("rejects garbage and excess precision", () => {
    expect(() => parseUnits("5e2", 6)).toThrow();
    expect(() => parseUnits("-1", 6)).toThrow();
    expect(() => parseUnits("1.0000001", 6)).toThrow();
  });
  it("adds basis points rounding up", () => {
    expect(addBps(10_000n, 50)).toBe(10_050n);
    expect(addBps(1n, 1)).toBe(2n);
    // min-out rounds down, so the bound never exceeds the slippage the owner allowed
    expect(subBps(10_000n, 100)).toBe(9_900n);
    expect(subBps(199n, 100)).toBe(197n);
    expect(() => subBps(1n, 10_001)).toThrow();
  });
});

describe("canonicalJson", () => {
  it("sorts keys and is whitespace-free", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, "x"], c: true } })).toBe('{"a":{"c":true,"d":[1,"x"]},"b":1}');
  });
  it("renders bigint as string and rejects undefined/floats", () => {
    expect(canonicalJson({ v: 10n })).toBe('{"v":"10"}');
    expect(() => canonicalJson({ v: undefined })).toThrow();
    expect(() => canonicalJson({ v: 1.5 })).toThrow();
  });
});
