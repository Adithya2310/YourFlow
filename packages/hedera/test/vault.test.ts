import { describe, expect, it } from "vitest";
import { encodeErrorResult } from "viem";
import { VAULT_ABI, decodeVaultError, invoiceKey, normalizeInvoiceId } from "../src/index.ts";

describe("vault client", () => {
  it("decodes a vault revert reported by the mirror node as hex", () => {
    const hex = encodeErrorResult({ abi: VAULT_ABI, errorName: "ReservedFunds", args: [100_000000n, -80_000000n] });
    expect(decodeVaultError(hex)).toBe("ReservedFunds(100000000, -80000000)");
  });

  it("leaves non-hex or unknown errors untouched", () => {
    expect(decodeVaultError("INSUFFICIENT_GAS")).toBe("INSUFFICIENT_GAS");
    expect(decodeVaultError("0xdeadbeef")).toBe("0xdeadbeef");
  });

  it("derives the same invoice key for the same vendor and invoice id however it is written", () => {
    expect(normalizeInvoiceId(" inv-2026 0412 ")).toBe("INV-20260412");
    expect(invoiceKey("acme-cloud", "inv-2026 0412")).toBe(invoiceKey("acme-cloud", "INV-20260412"));
    expect(invoiceKey("acme-cloud", "INV-1")).not.toBe(invoiceKey("other", "INV-1"));
  });
});
