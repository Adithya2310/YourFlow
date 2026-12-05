import { type ExtractedInvoice, type Policy, type SourceRef, type VendorRecord, parseUnits } from "@yourflow/core";
import { invoiceKey, normalizeInvoiceId } from "@yourflow/hedera";

export const MIN_CONFIDENCE = 0.8;

export type Verdict =
  | { kind: "ignored"; reason: string }
  | { kind: "review"; reasons: string[]; vendor: VendorRecord | null; partial: Partial<Resolved> }
  | { kind: "verified"; resolved: Resolved };

export interface Resolved {
  vendor: VendorRecord;
  invoiceId: string;
  amount: bigint;
  dueDate: string | null;
  invoiceKey: `0x${string}`;
}

export function senderDomain(from: string): string | null {
  const m = /@([A-Za-z0-9.-]+)>?\s*$/.exec(from.trim());
  return m ? m[1]!.toLowerCase() : null;
}

/** Vendors are identified by the owner-approved sender domain, never by a name the email claims. */
export function matchVendor(policy: Policy, from: string): VendorRecord | null {
  const domain = senderDomain(from);
  if (!domain) return null;
  return (
    policy.payments.vendors.find((v) => v.emailDomains.some((d) => domain === d.toLowerCase() || domain.endsWith(`.${d.toLowerCase()}`))) ??
    null
  );
}

function sameAccount(mentioned: string, vendor: VendorRecord): boolean {
  const m = mentioned.trim().toLowerCase();
  return m === vendor.payoutAccountId.toLowerCase();
}

/**
 * Deterministic gate between what the LLM claims and what YourFlow will act on. The payout
 * destination always comes from the policy's vendor record; email content can only push an
 * invoice into review, never change where money goes.
 */
export function validate(x: ExtractedInvoice, source: SourceRef, policy: Policy): Verdict {
  const vendor = matchVendor(policy, source.from);
  const reasons: string[] = [];

  if (x.requestsPayoutChange) reasons.push("Requests a change to payout details: needs an owner-signed policy update");
  if (!x.isInvoice) {
    return reasons.length
      ? { kind: "review", reasons, vendor, partial: {} }
      : { kind: "ignored", reason: "not an invoice" };
  }
  if (!vendor) reasons.push(`Unknown vendor: sender domain ${senderDomain(source.from) ?? "?"} is not owner-approved`);
  if (x.containsPayoutInstructions && x.mentionedPayoutAccount && vendor && !sameAccount(x.mentionedPayoutAccount, vendor)) {
    reasons.push(`Payout details in the email (${x.mentionedPayoutAccount}) differ from the approved vendor record`);
  }
  if (x.conflictingTotals) reasons.push("Conflicting totals in the message");
  if (x.confidence < MIN_CONFIDENCE) reasons.push(`Low extraction confidence (${x.confidence.toFixed(2)})`);

  const invoiceId = normalizeInvoiceId(x.invoiceId);
  if (!invoiceId) reasons.push("No invoice id");
  if (x.asset.trim().toUpperCase() !== policy.payments.asset) {
    reasons.push(`Asset ${x.asset || "(none)"} is not ${policy.payments.asset}`);
  }
  let amount: bigint | null = null;
  try {
    amount = parseUnits(x.amount, 6);
    if (amount <= 0n) throw new Error("non-positive");
  } catch {
    reasons.push(`Unreadable amount "${x.amount}"`);
    amount = null;
  }
  const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(x.dueDate) ? x.dueDate : null;

  if (vendor && amount !== null) {
    if (amount > BigInt(vendor.perInvoiceCap)) reasons.push("Amount exceeds the vendor's per-invoice cap");
    if (amount > BigInt(policy.payments.autoPayLimit)) reasons.push("Amount exceeds the auto-pay limit: owner approval required");
  }

  const key = vendor && invoiceId ? invoiceKey(vendor.vendorId, invoiceId) : undefined;
  if (reasons.length || !vendor || amount === null || !key) {
    return {
      kind: "review",
      reasons: reasons.length ? reasons : ["Incomplete invoice"],
      vendor,
      partial: { ...(vendor ? { vendor } : {}), invoiceId, ...(amount !== null ? { amount } : {}), dueDate, ...(key ? { invoiceKey: key } : {}) },
    };
  }
  return { kind: "verified", resolved: { vendor, invoiceId, amount, dueDate, invoiceKey: key } };
}
