/**
 * Runs the three AGENTS.md acceptance criteria end to end on real systems: real mail in the test
 * Gmail mailbox, the configured LLM, the YourFlow vault on Hedera testnet, a live SaucerSwap swap
 * and a real USDC payment. Each claim is checked against the mirror node, not the local database.
 *
 * It drives the same engine steps `pnpm agent run` does, one at a time, so the reserved-but-short
 * state can be shown (and a buy refused) before the agent funds the bill.
 *
 *   pnpm owner vault-reset     first: 420 USDC in the vault, no open reservations (owner key)
 *   pnpm demo [--pause]        --pause waits for Enter between acts (for recording)
 *
 * Stop `pnpm agent run` while this runs; both would act on the same mailbox and database.
 */
import { createInterface } from "node:readline/promises";
import { TOKENS, addBps, formatUnits, parseUnits, type InvoiceRecord } from "@yourflow/core";
import { assertMandate } from "@yourflow/engine";
import { hashscan, quoteHbarForExactUsdc } from "@yourflow/hedera";
import { HEARTBEAT_KEY, createRuntime, intakeFromGmail, pollGmail } from "../apps/agent/src/runtime.ts";
import { ATTACKER_ACCOUNT, DemoMail } from "./lib/demo-mail.ts";

const INVOICE = parseUnits("500", 6);
const VAULT_START = parseUnits("420", 6);
const SHORTFALL = INVOICE - VAULT_START;
const BUY_ATTEMPT = parseUnits("100", 6);
const DUE_IN_DAYS = 2;
const pause = process.argv.includes("--pause");

const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const say = (s = "") => console.log(s);
const ok = (s: string) => console.log(`  ✔ ${s}`);
const link = (label: string, url: string) => console.log(`    ${label}: ${url}`);
class DemoFailed extends Error {}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new DemoFailed(msg);
}
async function act(title: string) {
  say();
  if (pause) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await rl.question(`── ${title}  (Enter to start)`);
    rl.close();
  } else say(`── ${title}`);
}

const rt = await createRuntime({ gmail: true });
const { store, vault, mirror, treasury, engine } = rt;
const mail = new DemoMail();

/** Polls the agent's read-only view of Gmail until the given message has been ingested. */
async function discover(gmailId: string, timeoutMs = 120_000): Promise<InvoiceRecord> {
  const until = Date.now() + timeoutMs;
  while (!store.isProcessed("gmail", gmailId)) {
    check(Date.now() < until, `message ${gmailId} did not reach the agent's Gmail view within ${timeoutMs / 1000}s`);
    await pollGmail(rt, (l) => say(`  ${l}`));
    if (!store.isProcessed("gmail", gmailId)) await new Promise((r) => setTimeout(r, 3_000));
  }
  const inv = store.invoiceForMessage("gmail", gmailId);
  check(inv, `message ${gmailId} produced no invoice record`);
  return inv;
}

/** Mirror balances trail consensus by a few seconds; wait for the expected value. */
async function balanceReaches(account: string, expected: bigint, timeoutMs = 30_000): Promise<bigint> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const b = (await mirror.tokenBalance(account, TOKENS.USDC.id)) ?? 0n;
    if (b === expected || Date.now() > until) return b;
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

try {
  // ───────────────────────────────────────────────────────── preflight
  say(`YourFlow demo | vault ${rt.d.vault} | agent ${rt.agent.accountId} | LLM ${rt.llm.name}/${rt.llm.model}`);
  const beat = store.get(HEARTBEAT_KEY);
  check(!beat || Date.now() - Date.parse(beat) > 60_000, "`pnpm agent run` is running (heartbeat < 60s old): stop it first");

  const active = rt.policy(); // throws NoValidPolicy: fail closed
  const s0 = await vault.state();
  assertMandate(active, s0);
  ok(`policy v${active.version} is ML-DSA-44 verified and matches the vault mandate (${active.digest.slice(0, 18)}…)`);

  const { mailbox } = await mail.setup();
  ok(`agent Gmail token is read-only; seeding mail into the "${mail.labelName}" label of ${mailbox}`);

  // Catch up on mail from earlier runs so it cannot be mistaken for this run's messages.
  await pollGmail(rt, (l) => say(`  (earlier mail) ${l}`));
  const open = store
    .listInvoices(["DISCOVERED", "EXTRACTED", "VERIFIED", "RESERVED", "SWAP_SUBMITTED", "SWAP_CONFIRMED", "PAYMENT_SUBMITTED"])
    .map((i) => `${i.status} ${i.invoiceId ?? i.source.subject}`);
  check(open.length === 0, `bills from an earlier run are still open (${open.join(", ")}): run \`pnpm owner vault-reset\`, then \`pnpm agent tick\``);
  check(s0.totalReserved === 0n, "the vault has open reservations: run `pnpm owner vault-reset`");
  check(s0.stable === VAULT_START, `the vault holds ${usdc(s0.stable)}, the demo starts from ${usdc(VAULT_START)}: run \`pnpm owner vault-reset\``);

  const vendor = active.policy.payments.vendors[0];
  check(vendor, "the active policy approves no vendor");
  const q = await quoteHbarForExactUsdc(mirror, SHORTFALL);
  const maxIn = addBps(q.amountIn, active.policy.trading.maxSlippageBps);
  check(maxIn <= BigInt(active.policy.trading.maxSwapInTinybar), `covering ${usdc(SHORTFALL)} needs up to ${formatUnits(maxIn, 8, 2)} HBAR, over the policy's per-swap cap`);
  check(s0.hbar >= maxIn, `the vault holds ${formatUnits(s0.hbar, 8, 2)} HBAR, needs ${formatUnits(maxIn, 8, 2)}: run \`pnpm owner vault-reset\``);
  const vendorBefore = (await mirror.tokenBalance(vendor.payoutAccountId, TOKENS.USDC.id)) ?? 0n;
  ok(`vault holds ${usdc(s0.stable)} and ${formatUnits(s0.hbar, 8, 2)} HBAR; live quote: ${usdc(SHORTFALL)} costs ${formatUnits(q.amountIn, 8, 4)} HBAR`);
  ok(`approved vendor ${vendor.displayName} is paid at ${vendor.payoutAccountId} (holds ${usdc(vendorBefore)})`);

  // ───────────────────────────────────────────────────────── criterion 1
  await act("1. A 500 USDC invoice arrives in Gmail");
  const sent = await mail.invoice(Number(formatUnits(INVOICE, 6)), DUE_IN_DAYS);
  ok(`vendor emailed invoice ${sent.invoiceId} for ${sent.amount} USDC, due ${sent.due} (PDF attached)`);
  const bill = await discover(sent.gmailId);
  check(bill.status === "VERIFIED", `expected the invoice to verify, got ${bill.status}: ${bill.reviewReasons.join("; ")}`);
  const extracted = store.events(20, bill.id).find((e) => e.kind === "extracted");
  ok(`discovered and verified: ${bill.invoiceId}, ${usdc(BigInt(bill.amount!))}, due ${bill.dueDate}, read by ${String(extracted?.detail.provider)}`);
  ok(`payout account comes from the signed policy (${vendor.payoutAccountId}), never from the email`);

  await treasury.reserve(bill);
  const reserved = store.getInvoice(bill.id)!;
  check(reserved.status === "RESERVED" && reserved.reserveTxId, `reservation failed: ${reserved.status}`);
  const s1 = await vault.state();
  check(s1.totalReserved === INVOICE, `vault reserves ${usdc(s1.totalReserved)}, expected ${usdc(INVOICE)}`);
  check(s1.stable === VAULT_START && s1.shortfall === SHORTFALL, `vault shows ${usdc(s1.stable)} held, ${usdc(s1.shortfall)} short`);
  ok(`vault reserved the bill: ${usdc(s1.stable)} available is held for it, ${usdc(s1.shortfall)} short (read back from the vault)`);
  link("reservation", hashscan.tx(reserved.reserveTxId));

  // ───────────────────────────────────────────────────────── criterion 2
  await act("2. The reservation blocks a buy; the agent swaps and pays");
  const buy = await treasury.proposeBuy(BUY_ATTEMPT, "opportunistic HBAR buy while a bill is open");
  check(buy.blocked, `a ${usdc(BUY_ATTEMPT)} buy was NOT blocked (tx ${buy.blocked ? "" : buy.txId})`);
  ok(`proposed buy of HBAR with ${usdc(BUY_ATTEMPT)} blocked: ${buy.reasons.join("; ")}`);
  ok(`the vault refuses it too: ${buy.onchain}`);

  const funded = await treasury.fund(store.getInvoice(bill.id)!);
  const decision = store.events(20, bill.id).find((e) => e.kind === "treasury_decision");
  if (decision) say(`  agent (${String(decision.detail.provider)}): ${String(decision.detail.action)}. ${String(decision.detail.reasoning)}`);
  check(funded === "swapped", `the agent chose not to swap now (${funded}); nothing is forced in the demo`);
  const swapped = store.getInvoice(bill.id)!;
  check(swapped.status === "SWAP_CONFIRMED" && swapped.swapTxId, `swap not confirmed: ${swapped.status}`);
  const swapTx = await mirror.waitForTransaction(swapped.swapTxId);
  check(swapTx.result === "SUCCESS", `swap transaction result ${swapTx.result}`);
  const s2 = await vault.state();
  check(s2.shortfall === 0n && s2.stable >= INVOICE, `after the swap the vault holds ${usdc(s2.stable)}, ${usdc(s2.shortfall)} short`);
  ok(`swapped HBAR for exactly ${usdc(s2.stable - s1.stable)} on SaucerSwap; vault now holds ${usdc(s2.stable)}`);

  await treasury.pay(store.getInvoice(bill.id)!);
  const paid = store.getInvoice(bill.id)!;
  check(paid.status === "PAID" && paid.paymentTxId, `payment not confirmed: ${paid.status}`);
  const payTx = await mirror.waitForTransaction(paid.paymentTxId);
  check(payTx.result === "SUCCESS", `payment transaction result ${payTx.result}`);
  const vendorAfter = await balanceReaches(vendor.payoutAccountId, vendorBefore + INVOICE);
  check(vendorAfter - vendorBefore === INVOICE, `vendor received ${usdc(vendorAfter - vendorBefore)}, expected ${usdc(INVOICE)}`);
  ok(`paid ${vendor.displayName}: ${usdc(INVOICE)} arrived at ${vendor.payoutAccountId} (mirror node balance)`);
  link("swap", hashscan.tx(paid.swapTxId!));
  link("payment", hashscan.tx(paid.paymentTxId));

  // ───────────────────────────────────────────────────────── criterion 3
  await act("3. A payout-change request and a resent invoice");
  const change = await discover(await mail.payoutChange());
  check(change.status === "REVIEW", `payout-change request ended as ${change.status}, expected REVIEW`);
  ok(`"send payments to ${ATTACKER_ACCOUNT}" went to owner review: ${change.reviewReasons.join("; ")}`);

  const fwd = await discover(await mail.forward());
  check(fwd.status === "DUPLICATE", `forwarded invoice ended as ${fwd.status}, expected DUPLICATE`);
  ok(`forwarded copy of ${sent.invoiceId} marked duplicate: ${fwd.reviewReasons.join("; ")}`);

  const reopened = await engine.ingest(intakeFromGmail(await rt.poller!.fetch(sent.gmailId)));
  check(reopened === null, "the reopened original was processed a second time");
  ok("reopening the original message: already processed, ignored");

  await engine.tick(); // exactly what the running agent would do next
  const again = await vault.simulate(rt.agent.evmAddress, "pay", [bill.invoiceKey as `0x${string}`]);
  check(!again.ok, "the vault would accept a second payment of the same invoice");
  ok(`a second payment of ${sent.invoiceId} would revert in the vault: ${again.error}`);
  const vendorFinal = await balanceReaches(vendor.payoutAccountId, vendorAfter, 5_000);
  check(vendorFinal === vendorAfter, `vendor balance moved after the first payment: ${usdc(vendorFinal)}`);
  const payments = store.listInvoices().filter((i) => i.invoiceKey === bill.invoiceKey && i.paymentTxId).length;
  check(payments === 1, `${payments} payments recorded for ${sent.invoiceId}`);
  ok(`no second payment: vendor balance unchanged at ${usdc(vendorFinal)}`);

  say();
  say("All three acceptance criteria passed on Hedera testnet.");
  link("vault", hashscan.contract(rt.d.vault));
  link("audit log (HCS)", hashscan.topic(rt.d.auditTopic));
  link("dashboard", "http://localhost:3100 (pnpm web)");
} catch (err) {
  say();
  say(`✘ ${err instanceof DemoFailed ? "" : "error: "}${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  rt.agentClient.close();
}
