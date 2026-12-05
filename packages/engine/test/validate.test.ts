import { describe, expect, it } from "vitest";
import type { ExtractedInvoice, Policy, SourceRef } from "@yourflow/core";
import { invoiceKey } from "@yourflow/hedera";
import { matchVendor, validate } from "../src/validate.ts";

const policy: Policy = {
  payments: {
    asset: "USDC",
    tokenId: "0.0.5449",
    monthlyCap: "2000000000",
    autoPayLimit: "1000000000",
    vendors: [
      {
        vendorId: "acme-cloud",
        displayName: "Acme Cloud Hosting",
        emailDomains: ["acmecloud.example"],
        payoutAccountId: "0.0.6000001",
        perInvoiceCap: "1000000000",
        perVendorMonthlyCap: "1500000000",
      },
    ],
  },
  trading: {
    allowedSellAssets: ["HBAR"],
    allowedVenues: ["saucerswap-v1"],
    maxSwapInTinybar: "5000000000",
    maxMonthlySellTinybar: "50000000000",
    maxBuyStable: "200000000",
    maxSlippageBps: 100,
    quoteMaxAgeSeconds: 30,
  },
};

const src = (from = "Acme Billing <billing@acmecloud.example>"): SourceRef => ({
  connector: "gmail",
  messageId: "m1",
  rfc822MessageId: "<a@b>",
  threadId: "t1",
  receivedAt: "2026-12-05T10:00:00Z",
  from,
  subject: "Invoice INV-2026-0042",
  attachmentSha256: null,
});

const x = (over: Partial<ExtractedInvoice> = {}): ExtractedInvoice => ({
  isInvoice: true,
  vendorName: "Acme Cloud Hosting",
  invoiceId: "INV-2026-0042",
  amount: "500.00",
  asset: "USDC",
  dueDate: "2026-12-12",
  requestsPayoutChange: false,
  containsPayoutInstructions: false,
  mentionedPayoutAccount: "",
  conflictingTotals: false,
  looksLikeResend: false,
  confidence: 0.97,
  notes: "",
  ...over,
});

describe("validate", () => {
  it("verifies a clean invoice from an approved vendor and pays to the policy's account", () => {
    const v = validate(x(), src(), policy);
    expect(v.kind).toBe("verified");
    if (v.kind !== "verified") return;
    expect(v.resolved.amount).toBe(500_000_000n);
    expect(v.resolved.vendor.payoutAccountId).toBe("0.0.6000001");
    expect(v.resolved.invoiceKey).toBe(invoiceKey("acme-cloud", "inv-2026-0042 "));
  });

  it("routes a payout-change request to review even when it is not an invoice", () => {
    const v = validate(x({ isInvoice: false, requestsPayoutChange: true, amount: "", invoiceId: "" }), src(), policy);
    expect(v.kind).toBe("review");
    if (v.kind === "review") expect(v.reasons[0]).toMatch(/payout details/);
  });

  it("routes a different payout account in the email to review", () => {
    const v = validate(x({ containsPayoutInstructions: true, mentionedPayoutAccount: "0.0.9999999" }), src(), policy);
    expect(v.kind).toBe("review");
  });

  it("accepts an email that repeats the approved payout account", () => {
    const v = validate(x({ containsPayoutInstructions: true, mentionedPayoutAccount: "0.0.6000001" }), src(), policy);
    expect(v.kind).toBe("verified");
  });

  it("does not trust the vendor name: unknown sender domain goes to review", () => {
    const v = validate(x(), src("Acme Cloud Hosting <billing@acme-cloud-payments.example>"), policy);
    expect(v.kind).toBe("review");
    if (v.kind === "review") expect(v.reasons.join(" ")).toMatch(/Unknown vendor/);
  });

  it("routes conflicting totals, low confidence, wrong asset, and over-limit amounts to review", () => {
    expect(validate(x({ conflictingTotals: true }), src(), policy).kind).toBe("review");
    expect(validate(x({ confidence: 0.5 }), src(), policy).kind).toBe("review");
    expect(validate(x({ asset: "EUR" }), src(), policy).kind).toBe("review");
    expect(validate(x({ amount: "1000.01" }), src(), policy).kind).toBe("review");
  });

  it("ignores non-invoice mail with no payout request", () => {
    expect(validate(x({ isInvoice: false }), src(), policy).kind).toBe("ignored");
  });

  it("matches subdomains of approved domains only", () => {
    expect(matchVendor(policy, "x@mail.acmecloud.example")?.vendorId).toBe("acme-cloud");
    expect(matchVendor(policy, "x@acmecloud.example.evil")).toBeNull();
  });
});
