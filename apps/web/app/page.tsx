import { formatUnits, type InvoiceRecord } from "@yourflow/core";
import { hashscan } from "@yourflow/hedera";
import { snapshot, type Snapshot } from "../lib/data";
import { AutoRefresh } from "./refresh";

export const dynamic = "force-dynamic";

const usdc = (v: bigint | string | null | undefined, digits = 2) =>
  v === null || v === undefined ? "–" : Number(formatUnits(BigInt(v), 6)).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const hbar = (v: bigint) => Number(formatUnits(v, 8)).toLocaleString("en-US", { maximumFractionDigits: 2 });
const short = (s: string, n = 10) => (s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-6)}` : s);

export default async function Page() {
  const s = await snapshot();
  return (
    <main className="shell">
      <AutoRefresh />
      <Masthead s={s} />
      <Treasury s={s} />
      <div className="columns">
        <Bills s={s} />
        <aside className="side">
          <Review s={s} />
          <Trades s={s} />
          <PolicyPanel s={s} />
          <Audit s={s} />
        </aside>
      </div>
      <p className="foot">
        Policy signatures are ML-DSA-44 (FIPS 204), checked off-chain by two independent implementations before the owner
        installs the matching mandate in the vault. The vault enforces payees, caps, reservations and pay-once on-chain. Hedera
        account keys are still ECDSA, so transactions themselves are not yet post-quantum.
      </p>
    </main>
  );
}

function pauseReason(s: Snapshot): string | null {
  if (!s.vault) return s.vaultError ?? "The vault could not be read.";
  if (!s.policy) return s.policyError ?? "No signed policy is active.";
  if (s.vault.policyHash.toLowerCase() !== s.policy.digest.toLowerCase()) return "The vault mandate does not match the signed policy.";
  return null;
}

function Masthead({ s }: { s: Snapshot }) {
  const paused = pauseReason(s);
  const matches = paused === null;
  return (
    <header className="masthead">
      <h1 className="wordmark">
        YourFlow<span>treasury on Hedera testnet</span>
      </h1>
      <div className="seal">
        {s.deployments.vault && (
          <a href={hashscan.contract(s.deployments.vault)}>Vault {s.deployments.vault}</a>
        )}
        <span className="badge">
          <span className={`dot ${matches ? "" : "off"}`} />
          {matches ? (
            <span>
              Policy <strong>v{s.policy!.version}</strong> signed and installed
            </span>
          ) : (
            <span>Agent paused. {paused}</span>
          )}
        </span>
      </div>
    </header>
  );
}

function Treasury({ s }: { s: Snapshot }) {
  if (!s.vault) {
    return (
      <section className="treasury">
        <h2>Stablecoin in the vault</h2>
        <p className="empty">{s.vaultError}</p>
      </section>
    );
  }
  const v = s.vault;
  const reservedCovered = v.totalReserved < v.stable ? v.totalReserved : v.stable;
  const free = v.stable > v.totalReserved ? v.stable - v.totalReserved : 0n;
  const total = (v.stable > v.totalReserved ? v.stable : v.totalReserved) || 1n;
  const pct = (x: bigint) => `${(Number((x * 10_000n) / total) / 100).toFixed(2)}%`;
  const due = s.invoices.find((i) => ["RESERVED", "SWAP_SUBMITTED"].includes(i.status));
  return (
    <section className="treasury" aria-label="Vault balance against reserved bills">
      <h2>Stablecoin in the vault</h2>
      <p className="figure">
        {usdc(v.stable)}
        <small>USDC, with {hbar(v.hbar)} HBAR available to sell</small>
      </p>
      <div className="bar" role="img" aria-label={`${usdc(reservedCovered)} reserved, ${usdc(v.shortfall)} short, ${usdc(free)} free`}>
        <div className="seg reserved" style={{ flexBasis: pct(reservedCovered) }} />
        <div className="seg short" style={{ flexBasis: pct(v.shortfall) }} />
        <div className="seg free" style={{ flexBasis: pct(free) }} />
      </div>
      <div className="legend">
        <div>
          <span className="k"><span className="swatch" style={{ background: "var(--reserved)" }} />Reserved for bills</span>
          <b>{usdc(reservedCovered)}</b>
        </div>
        <div>
          <span className="k"><span className="swatch" style={{ background: "var(--short)" }} />Short</span>
          <b>{usdc(v.shortfall)}</b>
        </div>
        <div>
          <span className="k"><span className="swatch" style={{ background: "var(--free)" }} />Free to trade</span>
          <b>{usdc(free)}</b>
        </div>
      </div>
      {v.shortfall > 0n ? (
        <p className="caption">
          <strong>{usdc(v.shortfall)} USDC short</strong>
          {due?.dueDate ? ` for a bill due ${due.dueDate}` : ""}. The agent will sell the smallest amount of HBAR on SaucerSwap that
          covers exactly this gap, within the policy&apos;s swap limits.
        </p>
      ) : v.totalReserved > 0n ? (
        <p className="caption ok">
          <strong>Fully funded.</strong> Every reserved bill can be paid from the vault.
        </p>
      ) : (
        <p className="caption ok">
          <strong>No open bills.</strong> All {usdc(v.stable)} USDC is free.
        </p>
      )}
    </section>
  );
}

const ORDER: Record<string, number> = {
  DISCOVERED: 0,
  EXTRACTED: 0,
  VERIFIED: 1,
  RESERVED: 2,
  SWAP_SUBMITTED: 2,
  SWAP_CONFIRMED: 3,
  PAYMENT_SUBMITTED: 3,
  PAID: 4,
};

function Bills({ s }: { s: Snapshot }) {
  const bills = s.invoices.filter((i) => i.status !== "IGNORED");
  return (
    <section>
      <h3>Bills</h3>
      <p className="sub">Found in the Bills label of the team inbox, newest first.</p>
      {bills.length === 0 ? (
        <p className="empty">
          No bills yet. Send one with <code>pnpm seed invoice</code> and start the agent with <code>pnpm agent run</code>.
        </p>
      ) : (
        <ol className="ledger">
          {bills.map((inv) => (
            <Bill key={inv.id} inv={inv} s={s} />
          ))}
        </ol>
      )}
    </section>
  );
}

function Bill({ inv, s }: { inv: Snapshot["invoices"][number]; s: Snapshot }) {
  const vendor = s.policy?.policy.payments.vendors.find((v) => v.vendorId === inv.vendorId);
  const decision = s.events.find((e) => e.invoice_id === inv.id && e.kind === "treasury_decision");
  const failed = s.events.find((e) => e.invoice_id === inv.id && e.kind === "step_failed");
  const at = ORDER[inv.status] ?? -1;
  const paidWithoutSwap = inv.status === "PAID" && !inv.swapTxId;
  const steps: { name: string; tx?: string | null; state: "done" | "now" | "todo" | "skip"; note?: string }[] = [
    { name: "Received", state: at >= 0 ? "done" : "todo" },
    { name: "Verified", state: at >= 1 ? "done" : at === 0 ? "now" : "todo" },
    { name: "Reserved", tx: inv.reserveTxId, state: at >= 2 ? "done" : at === 1 ? "now" : "todo" },
    paidWithoutSwap
      ? { name: "Swap", state: "skip", note: "Not needed" }
      : { name: "Swapped", tx: inv.swapTxId, state: at >= 3 ? "done" : at === 2 ? "now" : "todo" },
    { name: "Paid", tx: inv.paymentTxId, state: at >= 4 ? "done" : at === 3 ? "now" : "todo" },
  ];
  return (
    <li className="bill">
      <div className="bill-head">
        <div>
          <div className="bill-title">
            {vendor?.displayName ?? inv.extracted?.vendorName ?? senderName(inv.source.from)}
            {inv.invoiceId ? ` invoice ${inv.invoiceId}` : ""}
          </div>
          <div className="bill-meta">
            {inv.source.subject}
            {inv.dueDate ? `, due ${inv.dueDate}` : ""}
            {vendor ? `, pays ${vendor.payoutAccountId}` : ""}
          </div>
        </div>
        <div className="bill-amount">{inv.amount ? `${usdc(inv.amount)} USDC` : ""}</div>
      </div>

      {inv.status === "REVIEW" && (
        <div className="outcome">
          <span className="review-tag">Waiting for the owner.</span> Nothing will be paid until the owner decides.
          <ul>
            {inv.reviewReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      )}
      {inv.status === "REJECTED" && (
        <div className="outcome dup">{inv.reviewReasons[0] ?? "Rejected"}. Nothing was paid for it.</div>
      )}
      {inv.status === "DUPLICATE" && (
        <div className="outcome dup">Duplicate of an earlier bill ({inv.reviewReasons[0]?.toLowerCase()}). It will not be paid again.</div>
      )}
      {at >= 0 && (
        <ol className="stepper">
          {steps.map((st) => (
            <li key={st.name} className={st.state}>
              <span className="name">{st.name}</span>
              {st.note}
              {st.tx && (
                <a href={hashscan.tx(st.tx)} target="_blank" rel="noreferrer">
                  View on HashScan
                </a>
              )}
            </li>
          ))}
        </ol>
      )}
      {decision && (
        <p className="why">
          <b>Agent decision ({String(decision.detail.provider)}):</b> {String(decision.detail.reasoning)}
        </p>
      )}
      {failed && !["PAID", "REVIEW", "DUPLICATE"].includes(inv.status) && (
        <p className="why">
          <b>Last attempt failed:</b> {String(failed.detail.error)}
        </p>
      )}
    </li>
  );
}

/** Display name from a From header, e.g. "Acme Billing <a@b>" gives "Acme Billing". Untrusted, shown as-is. */
function senderName(from: string): string {
  const m = /^\s*"?([^"<]+?)"?\s*</.exec(from);
  return m ? m[1] : from;
}

function Review({ s }: { s: Snapshot }) {
  const items = s.invoices.filter((i) => i.status === "REVIEW");
  return (
    <section>
      <h3>Needs your review</h3>
      {items.length === 0 ? (
        <p className="sub">Nothing waiting.</p>
      ) : (
        <>
          <ul className="plain">
            {items.map((i) => (
              <li key={i.id}>
                <span className="review-tag">{i.source.subject}</span>
                <div className="hash">{i.reviewReasons[0]}</div>
              </li>
            ))}
          </ul>
          <p className="hint">
            Payout details only change through a new policy you sign: <code>pnpm owner-cli policy-sign</code>
          </p>
        </>
      )}
    </section>
  );
}

function Trades({ s }: { s: Snapshot }) {
  if (s.trades.length === 0) return null;
  return (
    <section>
      <h3>Trades</h3>
      <ul className="plain">
        {s.trades.map((t) => (
          <li key={t.id}>
            <span className={t.status === "BLOCKED" ? "blocked-tag" : ""}>{t.status === "BLOCKED" ? "Blocked" : "Executed"}</span>{" "}
            {t.kind}
            <div className="hash">{t.reason}</div>
            {t.onchain_check && <div className="hash">On-chain check: {t.onchain_check}</div>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function PolicyPanel({ s }: { s: Snapshot }) {
  const p = s.policy;
  const v = s.vault;
  return (
    <section>
      <h3>Signed policy</h3>
      {!p ? (
        <p className="sub">
          {s.policyError ?? "No signed policy yet."} The owner signs one with <code>pnpm owner-cli policy-sign</code>.
        </p>
      ) : (
        <dl className="kv">
          <dt>Version</dt>
          <dd>v{p.version}</dd>
          <dt>Signature</dt>
          <dd>ML-DSA-44, verified</dd>
          <dt>Expires</dt>
          <dd>{new Date(p.expiresAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</dd>
          <dt>Monthly cap</dt>
          <dd>{usdc(p.policy.payments.monthlyCap, 0)} USDC</dd>
          <dt>Max HBAR per swap</dt>
          <dd>{hbar(BigInt(p.policy.trading.maxSwapInTinybar))}</dd>
          <dt>Payees</dt>
          <dd>{p.policy.payments.vendors.map((x) => `${x.displayName} (${x.payoutAccountId})`).join(", ")}</dd>
          <dt>Digest</dt>
          <dd className="hash">{short(p.digest, 14)}</dd>
          <dt>In vault</dt>
          <dd>{v && v.policyHash.toLowerCase() === p.digest.toLowerCase() ? "Matches" : "Does not match"}</dd>
        </dl>
      )}
    </section>
  );
}

function Audit({ s }: { s: Snapshot }) {
  if (!s.deployments.auditTopic) return null;
  return (
    <section>
      <h3>Public audit log</h3>
      <p className="sub">
        Decisions written to <a href={hashscan.topic(s.deployments.auditTopic)}>HCS topic {s.deployments.auditTopic}</a>. No email
        content or amounts.
      </p>
      {s.audit.length === 0 ? (
        <p className="sub">No messages yet.</p>
      ) : (
        <ul className="plain feed">
          {s.audit.map((m) => (
            <li key={m.seq}>
              <span className="seq">#{m.seq}</span>
              <span>
                {label(m)}
                <div className="hash">{m.at.slice(11, 19)} UTC</div>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function label(m: { kind: string; body: Record<string, unknown> }): string {
  switch (m.kind) {
    case "intake":
      return `Bill classified: ${String(m.body.decision)}`;
    case "reserved":
      return "Funds reserved for a bill";
    case "treasury_decision":
      return `Funding decision: ${String(m.body.action).replace(/_/g, " ")}`;
    case "swap_confirmed":
      return "HBAR sold to cover a shortfall";
    case "paid":
      return "Bill paid";
    case "trade_blocked":
      return "Trade blocked by a reservation";
    default:
      return m.kind;
  }
}

export type { InvoiceRecord };
