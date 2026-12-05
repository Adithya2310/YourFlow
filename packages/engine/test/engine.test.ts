import { describe, expect, it } from "vitest";
import type { ExtractedInvoice, Policy, SourceRef } from "@yourflow/core";
import type { LlmProvider } from "@yourflow/llm";
import { NoValidPolicy, type ActivePolicy } from "@yourflow/pq-auth";
import { Engine, Store, type AuditSink, type Treasury } from "../src/index.ts";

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
const active: ActivePolicy = { policy, version: 1, issuedAt: 1, expiresAt: 9e9, digest: "0xabc" };

const base: ExtractedInvoice = {
  isInvoice: true,
  vendorName: "Acme Cloud Hosting",
  invoiceId: "INV-1",
  amount: "500.00",
  asset: "USDC",
  dueDate: "2026-12-10",
  requestsPayoutChange: false,
  containsPayoutInstructions: false,
  mentionedPayoutAccount: "",
  conflictingTotals: false,
  looksLikeResend: false,
  confidence: 0.95,
  notes: "",
};

// Test doubles: the LLM answer is scripted per message subject; the audit sink records messages.
function setup(answers: Record<string, Partial<ExtractedInvoice>>, policyFn: () => ActivePolicy = () => active) {
  const store = new Store(":memory:");
  const llm: LlmProvider = {
    name: "anthropic",
    model: "stub",
    available: () => true,
    generateJson: async (req) => {
      const subject = /Subject: (.*)/.exec(req.user)?.[1] ?? "";
      return { ...base, ...answers[subject] };
    },
  };
  const published: { kind: string; data: Record<string, unknown> }[] = [];
  const audit: AuditSink = { publish: async (kind, data) => (published.push({ kind, data }), { txId: "0.0.1@1.1" }) };
  const engine = new Engine({ store, llm, audit, treasury: {} as Treasury, policy: policyFn });
  return { store, engine, published };
}

let n = 0;
const intake = (subject: string, opts: { from?: string; sha?: string | null; messageId?: string } = {}) => {
  const source: SourceRef = {
    connector: "gmail",
    messageId: opts.messageId ?? `m${++n}`,
    rfc822MessageId: `<${n}@x>`,
    threadId: `t${n}`,
    receivedAt: "2026-12-05T10:00:00Z",
    from: opts.from ?? "Acme Billing <billing@acmecloud.example>",
    subject,
    attachmentSha256: opts.sha === undefined ? `sha-${n}` : opts.sha,
  };
  return { source, message: { subject, from: source.from, date: "", bodyText: "body", attachments: [] } };
};

describe("engine intake (acceptance criteria 1 and 3)", () => {
  it("verifies a clean invoice and pays only the policy's account", async () => {
    const { engine } = setup({ "Invoice INV-1": {} });
    const inv = await engine.ingest(intake("Invoice INV-1"));
    expect(inv?.status).toBe("VERIFIED");
    expect(inv?.amount).toBe("500000000");
    expect(inv?.vendorId).toBe("acme-cloud");
  });

  it("routes a payout-wallet change request to review", async () => {
    const { engine } = setup({
      "Updated payout wallet": { isInvoice: false, invoiceId: "", amount: "", requestsPayoutChange: true, containsPayoutInstructions: true, mentionedPayoutAccount: "0.0.4242424" },
    });
    const inv = await engine.ingest(intake("Updated payout wallet", { sha: null }));
    expect(inv?.status).toBe("REVIEW");
    expect(inv?.reviewReasons.join(" ")).toMatch(/payout/);
  });

  it("marks a forwarded copy (same vendor + invoice id) as a duplicate of the original", async () => {
    const { engine } = setup({ "Invoice INV-1": {}, "Fwd: Invoice INV-1": { looksLikeResend: true } });
    const orig = await engine.ingest(intake("Invoice INV-1"));
    const fwd = await engine.ingest(intake("Fwd: Invoice INV-1"));
    expect(fwd?.status).toBe("DUPLICATE");
    expect(fwd?.duplicateOf).toBe(orig?.id);
  });

  it("marks the same PDF from any sender as a duplicate before calling the LLM", async () => {
    const { engine } = setup({ "Invoice INV-1": {} });
    const orig = await engine.ingest(intake("Invoice INV-1", { sha: "same-pdf" }));
    const fwd = await engine.ingest(intake("FW: please pay", { sha: "same-pdf", from: "Teammate <ops@ourteam.example>" }));
    expect(fwd?.status).toBe("DUPLICATE");
    expect(fwd?.duplicateOf).toBe(orig?.id);
    expect(fwd?.extracted).toBeNull();
  });

  it("never processes a reopened / re-labelled message twice", async () => {
    const { engine, store } = setup({ "Invoice INV-1": {} });
    await engine.ingest(intake("Invoice INV-1", { messageId: "gmail-123" }));
    expect(await engine.ingest(intake("Invoice INV-1", { messageId: "gmail-123" }))).toBeNull();
    expect(store.listInvoices()).toHaveLength(1);
  });

  it("fails closed with no valid policy and retries classification later", async () => {
    let valid = false;
    const { engine, store } = setup({ "Invoice INV-1": {} }, () => {
      if (!valid) throw new NoValidPolicy("none activated");
      return active;
    });
    await expect(engine.ingest(intake("Invoice INV-1"))).rejects.toThrow(/fail closed/);
    const [inv] = store.listInvoices();
    expect(inv?.status).toBe("DISCOVERED");
    valid = true;
    await engine.classify(inv!.id);
    expect(store.getInvoice(inv!.id)?.status).toBe("VERIFIED");
  });

  it("keeps private invoice details out of the public HCS audit messages", async () => {
    const { engine, published } = setup({ "Invoice INV-1": {} });
    await engine.ingest(intake("Invoice INV-1"));
    const text = JSON.stringify(published);
    expect(text).not.toMatch(/Acme|500|INV-1|acmecloud|0\.0\.6000001/);
    expect(published[0]?.data.invoiceKey).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
