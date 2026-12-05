import { describe, expect, it } from "vitest";
import { fromLongZero, hashscan, mirrorTxId, toLongZero } from "../src/index.ts";

describe("ids", () => {
  it("round-trips long-zero addresses", () => {
    expect(toLongZero("0.0.19264")).toBe("0x0000000000000000000000000000000000004b40");
    expect(fromLongZero("0x0000000000000000000000000000000000004b40")).toBe("0.0.19264");
    expect(fromLongZero("0x1234567890abcdef1234567890abcdef12345678")).toBeNull();
  });
  it("normalizes transaction ids for the mirror node and HashScan", () => {
    expect(mirrorTxId("0.0.123@1700000000.5")).toBe("0.0.123-1700000000-000000005");
    expect(hashscan.tx("0.0.123-1700000000-000000005")).toBe(
      "https://hashscan.io/testnet/transaction/0.0.123-1700000000-000000005",
    );
  });
});
