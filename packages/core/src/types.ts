import { z } from "zod";
import { NETWORK, POLICY_DOMAIN } from "./constants.ts";

export const HederaId = z.string().regex(/^0\.0\.\d+$/, "expected a Hedera entity id like 0.0.1234");
/** Non-negative integer amount in minor units, as a decimal string (JSON-safe bigint). */
export const Units = z.string().regex(/^\d+$/, "expected integer minor units");

// ---------------------------------------------------------------- policy (owner-signed)

export const VendorRecord = z.object({
  vendorId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/),
  displayName: z.string().min(1),
  /** Sender domains the owner associates with this vendor. Evidence only: never a payout source. */
  emailDomains: z.array(z.string().min(3)).min(1),
  /** The ONLY payout destination YourFlow will ever use for this vendor. */
  payoutAccountId: HederaId,
  /** Max per single invoice, USDC minor units. */
  perInvoiceCap: Units,
  /** Max paid to this vendor per 30-day window, USDC minor units. */
  perVendorMonthlyCap: Units,
});
export type VendorRecord = z.infer<typeof VendorRecord>;

export const PaymentPolicy = z.object({
  asset: z.literal("USDC"),
  tokenId: HederaId,
  /** Total payouts per 30-day window, minor units. */
  monthlyCap: Units,
  /** Invoices above this go to owner approval even if every other check passes. */
  autoPayLimit: Units,
  vendors: z.array(VendorRecord),
});
export type PaymentPolicy = z.infer<typeof PaymentPolicy>;

export const TradingPolicy = z.object({
  allowedSellAssets: z.array(z.literal("HBAR")).min(1),
  allowedVenues: z.array(z.literal("saucerswap-v1")).min(1),
  /** Max HBAR (tinybars) sold in one swap. */
  maxSwapInTinybar: Units,
  /** Max HBAR (tinybars) sold per 30-day window: the trading exposure limit. */
  maxMonthlySellTinybar: Units,
  /** Max stablecoin (minor units) spent by one trading buy. Only unreserved funds can be spent. */
  maxBuyStable: Units,
  /** Slippage buffer applied on top of a fresh quote. */
  maxSlippageBps: z.number().int().min(0).max(1_000),
  /** Quotes older than this are refreshed before execution. */
  quoteMaxAgeSeconds: z.number().int().min(5).max(600),
});
export type TradingPolicy = z.infer<typeof TradingPolicy>;

export const Policy = z.object({ payments: PaymentPolicy, trading: TradingPolicy });
export type Policy = z.infer<typeof Policy>;

const PayloadBase = {
  domain: z.literal(POLICY_DOMAIN),
  network: z.literal(NETWORK.name),
  chainId: z.literal(NETWORK.chainId),
  /** The vault contract this policy governs. An update for another vault is rejected. */
  vault: HederaId,
  /** Monotonically increasing across all actions. Replays and stale updates are rejected. */
  version: z.number().int().positive(),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
};

export const SetPolicyPayload = z.object({ ...PayloadBase, action: z.literal("set_policy"), policy: Policy });
export const RotateSignerPayload = z.object({
  ...PayloadBase,
  action: z.literal("rotate_signer"),
  /** base64 ML-DSA-44 public key that signs every later update. */
  newSignerPublicKey: z.string().min(1),
});
export const PolicyPayload = z.discriminatedUnion("action", [SetPolicyPayload, RotateSignerPayload]);
export type SetPolicyPayload = z.infer<typeof SetPolicyPayload>;
export type RotateSignerPayload = z.infer<typeof RotateSignerPayload>;
export type PolicyPayload = z.infer<typeof PolicyPayload>;

export const SignedPolicyUpdate = z.object({
  alg: z.literal("ML-DSA-44"),
  payload: PolicyPayload,
  /** base64 ML-DSA-44 signature over canonicalJson(payload), empty context. */
  signature: z.string().min(1),
});
export type SignedPolicyUpdate = z.infer<typeof SignedPolicyUpdate>;

// ---------------------------------------------------------------- invoices (connector-neutral)

export const InvoiceStatus = z.enum([
  "DISCOVERED",
  "IGNORED",
  "EXTRACTED",
  "REVIEW",
  "VERIFIED",
  "RESERVED",
  "SWAP_SUBMITTED",
  "SWAP_CONFIRMED",
  "PAYMENT_SUBMITTED",
  "PAID",
  "DUPLICATE",
  "REJECTED",
]);
export type InvoiceStatus = z.infer<typeof InvoiceStatus>;

/** Where an invoice came from. Every connector (Gmail today, WhatsApp later) fills this shape. */
export const SourceRef = z.object({
  connector: z.enum(["gmail", "fixture"]),
  /** Connector-local id (Gmail message id). */
  messageId: z.string(),
  /** RFC 822 Message-ID header, if any. Changes on forward: evidence only, never a dedupe key. */
  rfc822MessageId: z.string().nullable(),
  threadId: z.string().nullable(),
  receivedAt: z.string(),
  from: z.string(),
  subject: z.string(),
  attachmentSha256: z.string().nullable(),
});
export type SourceRef = z.infer<typeof SourceRef>;

/** What the extractor may claim. Untrusted: it only proposes; validators decide. */
export const ExtractedInvoice = z.object({
  isInvoice: z.boolean(),
  vendorName: z.string(),
  invoiceId: z.string(),
  /** Decimal string as printed, e.g. "500.00". */
  amount: z.string(),
  asset: z.string(),
  /** YYYY-MM-DD, or empty string when absent. */
  dueDate: z.string(),
  /** The email asks to change where money is sent (new wallet, new bank, "updated details"). */
  requestsPayoutChange: z.boolean(),
  /** The email/attachment contains a wallet address or bank details. Never used for payout. */
  containsPayoutInstructions: z.boolean(),
  /** The Hedera account / EVM address / IBAN mentioned as the payout destination, or "" if none. Evidence only. */
  mentionedPayoutAccount: z.string(),
  /** Totals disagree anywhere (body vs PDF, line items vs total). */
  conflictingTotals: z.boolean(),
  /** Forwarded copy, reminder, or re-send of an earlier invoice. */
  looksLikeResend: z.boolean(),
  /** 0..1; clamped by the validator (bounds are not sent to providers that reject them). */
  confidence: z.number(),
  notes: z.string(),
});
export type ExtractedInvoice = z.infer<typeof ExtractedInvoice>;

export const InvoiceRecord = z.object({
  id: z.string(),
  status: InvoiceStatus,
  source: SourceRef,
  extracted: ExtractedInvoice.nullable(),
  vendorId: z.string().nullable(),
  invoiceId: z.string().nullable(),
  /** USDC minor units. */
  amount: Units.nullable(),
  dueDate: z.string().nullable(),
  /** keccak256(vendorId, invoiceId) hex; the on-chain replay key. */
  invoiceKey: z.string().nullable(),
  reviewReasons: z.array(z.string()),
  reserveTxId: z.string().nullable(),
  swapTxId: z.string().nullable(),
  paymentTxId: z.string().nullable(),
  duplicateOf: z.string().nullable(),
  policyVersion: z.number().int().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type InvoiceRecord = z.infer<typeof InvoiceRecord>;
