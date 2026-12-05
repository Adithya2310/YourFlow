import { z } from "zod";
import type { Client } from "@hiero-ledger/sdk";
import { addBps, formatUnits, subBps, type InvoiceRecord, type Policy } from "@yourflow/core";
import {
  type Mirror,
  type VaultClient,
  type VaultState,
  VAULT_GAS,
  hashscan,
  quoteHbarForExactUsdc,
  quoteHbarOutForUsdc,
  toLongZero,
} from "@yourflow/hedera";
import { generateJson, type LlmProvider } from "@yourflow/llm";
import type { ActivePolicy } from "@yourflow/pq-auth";
import type { AuditSink } from "./audit.ts";
import type { Store } from "./db.ts";

export const TreasuryDecision = z.object({
  action: z.enum(["swap_now", "wait", "request_owner_review"]),
  reasoning: z.string(),
  recheckInMinutes: z.number(),
});
export type TreasuryDecision = z.infer<typeof TreasuryDecision>;

export interface TreasuryDeps {
  store: Store;
  vault: VaultClient;
  mirror: Mirror;
  agentClient: Client;
  agentEvm: `0x${string}`;
  llm: LlmProvider;
  audit: AuditSink;
  policy: () => ActivePolicy;
  now?: () => Date;
}

export class MandateMismatch extends Error {}

/** Every action re-checks that the on-chain mandate is exactly the ML-DSA-verified policy. */
export function assertMandate(active: ActivePolicy, s: VaultState) {
  if (s.policyHash.toLowerCase() !== active.digest.toLowerCase() || s.policyVersion !== BigInt(active.version)) {
    throw new MandateMismatch(
      `on-chain mandate v${s.policyVersion} ${s.policyHash} != verified policy v${active.version} ${active.digest}: failing closed`,
    );
  }
  if (Number(s.mandateExpiresAt) * 1000 <= Date.now()) throw new MandateMismatch("on-chain mandate expired: failing closed");
}

const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const hbar = (v: bigint) => `${formatUnits(v, 8, 4)} HBAR`;

export class Treasury {
  constructor(private readonly d: TreasuryDeps) {}

  private get now() {
    return this.d.now?.() ?? new Date();
  }

  /** VERIFIED -> RESERVED: record the full obligation on-chain for the policy's payee. */
  async reserve(inv: InvoiceRecord) {
    const { store, vault, agentClient } = this.d;
    const active = this.d.policy();
    const s = await vault.state();
    assertMandate(active, s);
    const vendor = active.policy.payments.vendors.find((v) => v.vendorId === inv.vendorId);
    if (!vendor || !inv.invoiceKey || !inv.amount) throw new Error(`invoice ${inv.id} is not resolvable against policy v${active.version}`);
    const amount = BigInt(inv.amount);
    const onchain = await vault.reservation(inv.invoiceKey as `0x${string}`);
    if (onchain.status === "Cancelled") return this.rejectCancelled(inv);
    if (onchain.status !== "None") {
      // Already recorded on-chain (e.g. crash after submit): adopt it, never re-submit.
      store.update(inv.id, { status: onchain.status === "Paid" ? "PAID" : "RESERVED" });
      store.event(inv.id, "reserve_adopted", { onchainStatus: onchain.status });
      return;
    }
    const r = await vault.write(agentClient, "reserve", [inv.invoiceKey as `0x${string}`, toLongZero(vendor.payoutAccountId), amount], {
      gas: VAULT_GAS.reserve,
      beforeSubmit: (txId) => {
        store.update(inv.id, { reserveTxId: txId });
        store.event(inv.id, "reserve_submitted", { txId });
      },
    });
    if (!r.ok) {
      store.event(inv.id, "reserve_failed", { txId: r.txId, status: r.status, error: r.error ?? null });
      throw new Error(`reserve reverted: ${r.error ?? r.status}`);
    }
    const after = await vault.state();
    store.update(inv.id, { status: "RESERVED", policyVersion: active.version });
    const covered = after.stable < amount ? after.stable : amount;
    store.event(inv.id, "reserved", {
      txId: r.txId,
      link: hashscan.tx(r.txId),
      amount: usdc(amount),
      covered: usdc(covered),
      shortfall: usdc(after.shortfall),
      free: usdc(after.freeStable < 0n ? 0n : after.freeStable),
    });
    await this.d.audit.publish("reserved", { invoiceKey: inv.invoiceKey, policyVersion: active.version, tx: r.txId });
  }

  /**
   * RESERVED: cover any shortfall. A fresh quote sizes the smallest sale (exact-output: the vault
   * receives exactly the shortfall). Policy gates decide which actions are permitted; the LLM
   * picks among the permitted ones based on due date and price; the vault enforces it all again.
   */
  async fund(inv: InvoiceRecord): Promise<"paid_ready" | "swapped" | "waiting" | "review"> {
    const { store, vault, mirror } = this.d;
    const recheckAt = store.get(`recheck:${inv.id}`);
    if (recheckAt && Date.parse(recheckAt) > this.now.getTime()) return "waiting";

    const active = this.d.policy();
    const policy = active.policy;
    const s = await vault.state();
    assertMandate(active, s);
    if ((await vault.reservation(inv.invoiceKey as `0x${string}`)).status === "Cancelled") {
      await this.rejectCancelled(inv);
      return "review";
    }
    if (s.shortfall === 0n) return "paid_ready";

    const quote = await quoteHbarForExactUsdc(mirror, s.shortfall);
    const maxIn = addBps(quote.amountIn, policy.trading.maxSlippageBps);
    const violations = this.swapViolations(policy, s, maxIn);
    const dueInDays = inv.dueDate ? Math.ceil((Date.parse(`${inv.dueDate}T23:59:59Z`) - this.now.getTime()) / 86_400_000) : null;
    const allowed: TreasuryDecision["action"][] = violations.length ? ["wait", "request_owner_review"] : ["swap_now", "wait", "request_owner_review"];

    const snapshot = {
      invoice: { amount: usdc(BigInt(inv.amount!)), dueDate: inv.dueDate ?? "none", dueInDays, today: this.now.toISOString().slice(0, 10) },
      vault: {
        usdc: usdc(s.stable),
        reservedForBills: usdc(s.totalReserved),
        shortfall: usdc(s.shortfall),
        hbar: hbar(s.hbar),
      },
      liveQuote: {
        venue: "SaucerSwap V1 (HBAR->USDC pool, Hedera testnet)",
        exactOutput: usdc(s.shortfall),
        hbarRequired: hbar(quote.amountIn),
        maxWithSlippage: hbar(maxIn),
        impliedPrice: `${(Number(quote.amountIn) / 1e8 / (Number(s.shortfall) / 1e6)).toFixed(6)} HBAR per USDC`,
      },
      policyLimits: {
        maxSwapIn: hbar(BigInt(policy.trading.maxSwapInTinybar)),
        monthlySellCap: hbar(BigInt(policy.trading.maxMonthlySellTinybar)),
        soldThisWindow: hbar(s.soldInWindowTinybar),
        slippageBps: policy.trading.maxSlippageBps,
      },
      policyViolationsIfSwappingNow: violations,
      allowedActions: allowed,
    };

    const decision = await generateJson(this.d.llm, {
      task: "treasury_decision",
      system: `You are YourFlow's treasury agent. A verified vendor invoice is reserved but the stablecoin
balance is short. Decide how to fund it. The sale size is fixed by policy (the smallest HBAR sale
that yields exactly the shortfall); you decide only whether to sell now, wait, or escalate.
Choose ONLY from allowedActions. Prefer paying on time: if the invoice is due within a few days and a
swap is permitted, swap now. Waiting only makes sense with ample time before the due date. If no swap
is permitted and the due date is close, request owner review. Keep reasoning to 1-3 sentences that
cite the concrete numbers.`,
      user: JSON.stringify(snapshot, null, 2),
      schema: TreasuryDecision,
      effort: "medium",
    });
    const dec = decision.value;
    store.event(inv.id, "treasury_decision", {
      action: dec.action,
      reasoning: dec.reasoning,
      provider: `${decision.provider}/${decision.model}`,
      quoteHbar: hbar(quote.amountIn),
      shortfall: usdc(s.shortfall),
      violations,
    });
    if (!allowed.includes(dec.action)) {
      throw new Error(`LLM chose "${dec.action}", which policy does not permit now (allowed: ${allowed.join(", ")})`);
    }
    await this.d.audit.publish("treasury_decision", {
      invoiceKey: inv.invoiceKey,
      policyVersion: active.version,
      action: dec.action,
      model: `${decision.provider}/${decision.model}`,
    });

    if (dec.action === "wait") {
      const minutes = Math.min(Math.max(dec.recheckInMinutes, 5), 24 * 60);
      store.set(`recheck:${inv.id}`, new Date(this.now.getTime() + minutes * 60_000).toISOString());
      return "waiting";
    }
    if (dec.action === "request_owner_review") {
      store.update(inv.id, { status: "REVIEW", reviewReasons: [...inv.reviewReasons, `Funding escalated: ${dec.reasoning}`] });
      return "review";
    }
    await this.swap(inv, s.shortfall, maxIn, quote.quotedAt, policy);
    return "swapped";
  }

  swapViolations(policy: Policy, s: VaultState, maxIn: bigint): string[] {
    const v: string[] = [];
    if (!policy.trading.allowedSellAssets.includes("HBAR")) v.push("HBAR is not an approved sell asset");
    if (!policy.trading.allowedVenues.includes("saucerswap-v1")) v.push("SaucerSwap V1 is not an approved venue");
    if (maxIn > BigInt(policy.trading.maxSwapInTinybar)) v.push(`sale ${hbar(maxIn)} exceeds per-swap cap ${hbar(BigInt(policy.trading.maxSwapInTinybar))}`);
    if (s.soldInWindowTinybar + maxIn > BigInt(policy.trading.maxMonthlySellTinybar)) v.push("would exceed the 30-day HBAR sell cap");
    if (s.hbar < maxIn) v.push(`vault holds ${hbar(s.hbar)}, needs ${hbar(maxIn)}`);
    return v;
  }

  private async swap(inv: InvoiceRecord, amountOut: bigint, maxIn: bigint, quotedAt: number, policy: Policy) {
    const { store, vault, mirror, agentClient } = this.d;
    let max = maxIn;
    if (Date.now() - quotedAt > policy.trading.quoteMaxAgeSeconds * 1000) {
      const fresh = await quoteHbarForExactUsdc(mirror, amountOut);
      max = addBps(fresh.amountIn, policy.trading.maxSlippageBps);
      // The price moved since the decision: re-check the cap rather than send a swap the vault must revert.
      const cap = BigInt(policy.trading.maxSwapInTinybar);
      if (max > cap) throw new Error(`fresh quote needs up to ${hbar(max)}, over the per-swap cap ${hbar(cap)}; will re-decide next tick`);
    }
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 120);
    const hbarBefore = (await vault.state()).hbar;
    const r = await vault.write(agentClient, "swapHbarForExactStable", [amountOut, max, deadline], {
      gas: VAULT_GAS.swapHbarForExactStable,
      beforeSubmit: (txId) => {
        store.update(inv.id, { status: "SWAP_SUBMITTED", swapTxId: txId });
        store.event(inv.id, "swap_submitted", { txId, amountOut: usdc(amountOut), maxIn: hbar(max) });
      },
    });
    if (!r.ok) {
      store.update(inv.id, { status: "RESERVED" });
      store.event(inv.id, "swap_failed", { txId: r.txId, status: r.status, error: r.error ?? null });
      throw new Error(`swap reverted: ${r.error ?? r.status}`);
    }
    await this.confirmSwap(inv.id, r.txId, hbarBefore);
  }

  async confirmSwap(invoiceId: string, txId: string, hbarBefore?: bigint) {
    const { store, mirror, vault } = this.d;
    const tx = await mirror.waitForTransaction(txId);
    if (tx.result !== "SUCCESS") {
      store.update(invoiceId, { status: "RESERVED" });
      store.event(invoiceId, "swap_failed", { txId, result: tx.result });
      return;
    }
    const s = await vault.state();
    store.update(invoiceId, { status: "SWAP_CONFIRMED" });
    store.event(invoiceId, "swap_confirmed", {
      txId,
      link: hashscan.tx(txId),
      ...(hbarBefore !== undefined ? { hbarSold: hbar(hbarBefore - s.hbar) } : {}),
      shortfallAfter: usdc(s.shortfall),
    });
    const inv = store.getInvoice(invoiceId);
    await this.d.audit.publish("swap_confirmed", { invoiceKey: inv?.invoiceKey ?? null, policyVersion: inv?.policyVersion ?? null, tx: txId });
  }

  /** RESERVED (no shortfall) or SWAP_CONFIRMED -> PAID, after confirming the balance covers it. */
  async pay(inv: InvoiceRecord) {
    const { store, vault, agentClient, mirror } = this.d;
    const active = this.d.policy();
    const s = await vault.state();
    assertMandate(active, s);
    const amount = BigInt(inv.amount!);
    if (s.stable < amount) throw new Error(`vault holds ${usdc(s.stable)}, invoice needs ${usdc(amount)}`);
    const onchain = await vault.reservation(inv.invoiceKey as `0x${string}`);
    if (onchain.status === "Cancelled") return this.rejectCancelled(inv);
    if (onchain.status === "Paid") {
      store.update(inv.id, { status: "PAID" });
      store.event(inv.id, "payment_adopted", { note: "already paid on-chain" });
      return;
    }
    const r = await vault.write(agentClient, "pay", [inv.invoiceKey as `0x${string}`], {
      gas: VAULT_GAS.pay,
      beforeSubmit: (txId) => {
        store.update(inv.id, { status: "PAYMENT_SUBMITTED", paymentTxId: txId });
        store.event(inv.id, "payment_submitted", { txId });
      },
    });
    if (!r.ok) {
      store.update(inv.id, { status: inv.status });
      store.event(inv.id, "payment_failed", { txId: r.txId, status: r.status, error: r.error ?? null });
      throw new Error(`payment reverted: ${r.error ?? r.status}`);
    }
    await mirror.waitForTransaction(r.txId);
    await this.confirmPayment(inv.id, r.txId);
  }

  async confirmPayment(invoiceId: string, txId: string) {
    const { store, mirror } = this.d;
    const tx = await mirror.waitForTransaction(txId);
    const inv = store.getInvoice(invoiceId)!;
    if (tx.result !== "SUCCESS") {
      store.update(invoiceId, { status: inv.swapTxId ? "SWAP_CONFIRMED" : "RESERVED" });
      store.event(invoiceId, "payment_failed", { txId, result: tx.result });
      return;
    }
    store.update(invoiceId, { status: "PAID" });
    store.event(invoiceId, "paid", { txId, link: hashscan.tx(txId), amount: usdc(BigInt(inv.amount!)) });
    await this.d.audit.publish("paid", { invoiceKey: inv.invoiceKey, policyVersion: inv.policyVersion, tx: txId });
  }

  /**
   * Uncertain submissions are reconciled from the mirror node and the vault, never retried blindly.
   * A Hedera transaction cannot reach consensus after its 120 s valid duration, so "not found
   * after 3 minutes" means it never happened.
   */
  async reconcile(inv: InvoiceRecord) {
    const { store, mirror, vault } = this.d;
    const txId = inv.status === "SWAP_SUBMITTED" ? inv.swapTxId : inv.paymentTxId;
    if (!txId) return;
    const tx = await mirror.transaction(txId);
    if (tx) {
      store.event(inv.id, "reconciled", { txId, result: tx.result });
      if (inv.status === "SWAP_SUBMITTED") await this.confirmSwap(inv.id, txId);
      else await this.confirmPayment(inv.id, txId);
      return;
    }
    const age = Date.now() - Date.parse(inv.updatedAt);
    if (age < 180_000) return;
    if (inv.status === "PAYMENT_SUBMITTED") {
      const onchain = await vault.reservation(inv.invoiceKey as `0x${string}`);
      store.update(inv.id, { status: onchain.status === "Paid" ? "PAID" : inv.swapTxId ? "SWAP_CONFIRMED" : "RESERVED" });
    } else {
      store.update(inv.id, { status: "RESERVED" });
    }
    store.event(inv.id, "reconciled", { txId, result: "never reached consensus", onchain: inv.status });
  }

  /** The owner cancelled this bill's reservation in the vault. Final: the key can never be reserved again. */
  private async rejectCancelled(inv: InvoiceRecord) {
    this.d.store.update(inv.id, { status: "REJECTED", reviewReasons: ["The owner cancelled this bill's reservation in the vault"] });
    this.d.store.event(inv.id, "reservation_cancelled", { invoiceKey: inv.invoiceKey });
  }

  /**
   * A trading proposal: spend `amountIn` USDC on HBAR. Reserved stablecoin always wins: the
   * off-chain policy blocks it first, and a free on-chain dry run shows the vault would revert too.
   */
  async proposeBuy(amountIn: bigint, why: string) {
    const { store, vault } = this.d;
    const active = this.d.policy();
    const s = await vault.state();
    assertMandate(active, s);
    const reasons: string[] = [];
    const codes: string[] = [];
    if (amountIn > BigInt(active.policy.trading.maxBuyStable)) {
      reasons.push(`over per-buy cap ${usdc(BigInt(active.policy.trading.maxBuyStable))}`);
      codes.push("over_buy_cap");
    }
    if (s.freeStable < amountIn) {
      reasons.push(
        `would consume funds reserved for verified bills (free ${usdc(s.freeStable > 0n ? s.freeStable : 0n)}, reserved ${usdc(s.totalReserved)})`,
      );
      codes.push("reserved_funds");
    }
    const sim = await vault.simulate(this.d.agentEvm, "buyHbarWithStable", [amountIn, 1n, BigInt(Math.floor(Date.now() / 1000) + 120)]);
    const onchain = sim.ok ? "vault would accept" : `vault reverts with ${sim.error}${sim.args ? `(${sim.args.map(String).join(", ")})` : ""}`;
    if (reasons.length) {
      store.recordTrade({ kind: `buy HBAR with ${usdc(amountIn)} (${why})`, amountIn, status: "BLOCKED", reason: reasons.join("; "), onchainCheck: onchain });
      store.event(null, "trade_blocked", { amountIn: usdc(amountIn), why, reasons, onchain });
      // Public topic: reason codes and the revert name only, never amounts.
      await this.d.audit.publish("trade_blocked", {
        policyVersion: active.version,
        reason: codes.join(","),
        onchain: sim.ok ? "accept" : /^\w+$/.test(sim.error) ? sim.error : "reverted",
      });
      return { blocked: true as const, reasons, onchain };
    }
    // Fresh exact-input quote; the vault's router call reverts if the pool pays less than this.
    const quotedOut = await quoteHbarOutForUsdc(this.d.mirror, amountIn);
    const minOut = subBps(quotedOut, active.policy.trading.maxSlippageBps);
    const r = await vault.write(this.d.agentClient, "buyHbarWithStable", [amountIn, minOut, BigInt(Math.floor(Date.now() / 1000) + 120)], {
      gas: VAULT_GAS.buyHbarWithStable,
    });
    store.recordTrade({
      kind: `buy HBAR with ${usdc(amountIn)} (${why})`,
      amountIn,
      status: "EXECUTED",
      reason: r.ok ? `within policy, min ${minOut} tinybar out` : `reverted: ${r.error ?? r.status}`,
      onchainCheck: r.txId,
    });
    return { blocked: false as const, txId: r.txId, ok: r.ok };
  }
}
