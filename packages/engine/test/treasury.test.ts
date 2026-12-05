import { describe, expect, it } from "vitest";
import type { Client } from "@hiero-ledger/sdk";
import type { Policy, SourceRef } from "@yourflow/core";
import type { Mirror, VaultClient, VaultState } from "@yourflow/hedera";
import type { LlmProvider } from "@yourflow/llm";
import type { ActivePolicy } from "@yourflow/pq-auth";
import { MandateMismatch, Store, Treasury, type AuditSink } from "../src/index.ts";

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
const DIGEST = "0x" + "ab".repeat(32);
const active: ActivePolicy = { policy, version: 3, issuedAt: 1, expiresAt: 9e9, digest: DIGEST as `0x${string}` };
const KEY = ("0x" + "11".repeat(32)) as `0x${string}`;

/** The demo position: 420 USDC held, a 500 USDC bill reserved, 80 short. */
const reservedState: VaultState = {
  vault: "0.0.9",
  stable: 420_000000n,
  hbar: 60_00000000n,
  totalReserved: 500_000000n,
  freeStable: -80_000000n,
  shortfall: 80_000000n,
  policyHash: DIGEST as `0x${string}`,
  policyVersion: 3n,
  mandateExpiresAt: 9_999_999_999n,
  maxSwapInTinybar: 50_00000000n,
  maxMonthlySellTinybar: 500_00000000n,
  soldInWindowTinybar: 0n,
  monthlyCap: 2000_000000n,
  paidInWindow: 0n,
  maxBuyStable: 200_000000n,
  agent: "0x0000000000000000000000000000000000000001",
  owner: "0x0000000000000000000000000000000000000002",
};

// Test doubles for the chain: every write is recorded so a test can assert that nothing was sent.
function setup(opts: { state?: Partial<VaultState>; reservation?: "None" | "Reserved" | "Paid" | "Cancelled" } = {}) {
  const store = new Store(":memory:");
  const writes: string[] = [];
  const published: string[] = [];
  const publishedData: Record<string, unknown>[] = [];
  const vault = {
    state: async () => ({ ...reservedState, ...opts.state }),
    reservation: async () => ({ payee: "0x0", amount: 500_000000n, status: opts.reservation ?? "Reserved" }),
    simulate: async (_from: string, fn: string) =>
      fn === "buyHbarWithStable" ? { ok: false, error: "ReservedFunds", args: [100_000000n, -80_000000n] } : { ok: false, error: "?" },
    write: async (_c: unknown, fn: string) => {
      writes.push(fn);
      return { ok: true, txId: "0.0.5@1.1", status: "SUCCESS" };
    },
  } as unknown as VaultClient;
  const audit: AuditSink = { publish: async (kind, data) => (published.push(kind), publishedData.push(data), { txId: "0.0.1@1.1" }) };
  const treasury = new Treasury({
    store,
    vault,
    mirror: {} as Mirror,
    agentClient: {} as Client,
    agentEvm: "0x0000000000000000000000000000000000000001",
    llm: {} as LlmProvider,
    audit,
    policy: () => active,
  });
  const source: SourceRef = {
    connector: "gmail",
    messageId: "m1",
    rfc822MessageId: null,
    threadId: null,
    receivedAt: "2026-12-05T10:00:00Z",
    from: "Acme Billing <billing@acmecloud.example>",
    subject: "Invoice INV-1",
    attachmentSha256: "sha",
  };
  const inv = store.createInvoice(source, {});
  store.update(inv.id, { status: "VERIFIED", vendorId: "acme-cloud", invoiceId: "INV-1", amount: "500000000", invoiceKey: KEY });
  return { store, treasury, writes, published, publishedData, id: inv.id };
}

describe("treasury: reserve before trade (acceptance criterion 2)", () => {
  it("blocks a buy that would consume reserved stablecoin, off-chain and in the vault's dry run", async () => {
    const { store, treasury, writes, published, publishedData } = setup();
    const r = await treasury.proposeBuy(100_000000n, "opportunistic HBAR buy");
    expect(r.blocked).toBe(true);
    if (!r.blocked) return;
    expect(r.reasons.join(" ")).toMatch(/reserved for verified bills/);
    expect(r.onchain).toBe("vault reverts with ReservedFunds(100000000, -80000000)");
    expect(writes).toEqual([]); // nothing was submitted
    expect(store.trades(5)[0]).toMatchObject({ status: "BLOCKED" });
    expect(published).toEqual(["trade_blocked"]);
    // the public topic gets codes only, no amounts
    expect(publishedData[0]).toEqual({ policyVersion: 3, reason: "reserved_funds", onchain: "ReservedFunds" });
  });

  it("refuses to act when the vault mandate is not the verified policy", async () => {
    const { treasury, writes } = setup({ state: { policyHash: ("0x" + "cd".repeat(32)) as `0x${string}` } });
    await expect(treasury.proposeBuy(1n, "x")).rejects.toBeInstanceOf(MandateMismatch);
    expect(writes).toEqual([]);
  });
});

describe("treasury: owner-cancelled reservations", () => {
  it("rejects instead of adopting a reservation the owner cancelled", async () => {
    const { store, treasury, writes, id } = setup({ reservation: "Cancelled" });
    await treasury.reserve(store.getInvoice(id)!);
    expect(store.getInvoice(id)!.status).toBe("REJECTED");
    expect(writes).toEqual([]);
  });

  it("never pays a cancelled reservation", async () => {
    const { store, treasury, writes, id } = setup({ reservation: "Cancelled", state: { shortfall: 0n, stable: 500_000000n } });
    store.update(id, { status: "RESERVED" });
    expect(await treasury.fund(store.getInvoice(id)!)).toBe("review");
    await treasury.pay(store.getInvoice(id)!);
    expect(store.getInvoice(id)!.status).toBe("REJECTED");
    expect(writes).toEqual([]);
  });

  it("adopts a live on-chain reservation after a crash instead of reserving twice", async () => {
    const { store, treasury, writes, id } = setup({ reservation: "Reserved" });
    await treasury.reserve(store.getInvoice(id)!);
    expect(store.getInvoice(id)!.status).toBe("RESERVED");
    expect(writes).toEqual([]);
  });
});
