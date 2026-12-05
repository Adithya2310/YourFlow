import type { InvoiceRecord } from "@yourflow/core";
import type { LlmProvider } from "@yourflow/llm";
import type { ActivePolicy } from "@yourflow/pq-auth";
import type { AuditSink } from "./audit.ts";
import type { Store } from "./db.ts";
import { extractInvoice, type InboundMessage } from "./extract.ts";
import type { Treasury } from "./treasury.ts";
import { validate } from "./validate.ts";

/** What a connector hands the engine. Gmail fills it today; other connectors reuse the shape. */
export interface Intake {
  source: InvoiceRecord["source"];
  message: InboundMessage;
}

export interface EngineDeps {
  store: Store;
  llm: LlmProvider;
  treasury: Treasury;
  audit: AuditSink;
  /** Throws NoValidPolicy when there is no unexpired, verified policy: the engine fails closed. */
  policy: () => ActivePolicy;
}

export class Engine {
  constructor(private readonly d: EngineDeps) {}

  /** Record a new message exactly once, then classify it. Re-delivered message ids are ignored. */
  async ingest(intake: Intake): Promise<InvoiceRecord | null> {
    const { store } = this.d;
    if (store.isProcessed(intake.source.connector, intake.source.messageId)) return null;
    const inv = store.createInvoice(intake.source, intake.message);
    store.markProcessed(intake.source.connector, intake.source.messageId, inv.id);
    await this.classify(inv.id);
    return store.getInvoice(inv.id);
  }

  /** DISCOVERED -> IGNORED | REVIEW | VERIFIED | DUPLICATE */
  async classify(id: string) {
    const { store, audit } = this.d;
    const inv = store.getInvoice(id)!;
    const message = store.message<InboundMessage>(id);
    if (!message) throw new Error(`invoice ${id} has no stored message`);

    // Same PDF bytes as a live invoice: a forward / re-send / reopened copy. Never a second payment.
    if (inv.source.attachmentSha256) {
      const orig = store.findByAttachmentHash(inv.source.attachmentSha256, id);
      if (orig) {
        store.update(id, { status: "DUPLICATE", duplicateOf: orig.id, reviewReasons: ["Same invoice document as an earlier message"] });
        store.event(id, "duplicate", { of: orig.id, by: "attachment sha256", originalStatus: orig.status });
        await audit.publish("intake", { decision: "duplicate", invoiceKey: orig.invoiceKey, policyVersion: null });
        return;
      }
    }

    const active = this.d.policy();
    const extraction = await extractInvoice(this.d.llm, message);
    const x = extraction.value;
    store.update(id, { status: "EXTRACTED", extracted: x, llmProvider: extraction.provider, llmModel: extraction.model, policyVersion: active.version });
    store.event(id, "extracted", {
      provider: `${extraction.provider}/${extraction.model}`,
      ms: extraction.ms,
      isInvoice: x.isInvoice,
      invoiceId: x.invoiceId,
      amount: `${x.amount} ${x.asset}`,
      flags: Object.entries({
        requestsPayoutChange: x.requestsPayoutChange,
        containsPayoutInstructions: x.containsPayoutInstructions,
        conflictingTotals: x.conflictingTotals,
        looksLikeResend: x.looksLikeResend,
      })
        .filter(([, v]) => v)
        .map(([k]) => k),
      confidence: x.confidence,
    });

    const verdict = validate(x, inv.source, active.policy);
    if (verdict.kind === "ignored") {
      store.update(id, { status: "IGNORED", reviewReasons: [verdict.reason] });
      store.event(id, "ignored", { reason: verdict.reason });
      return;
    }

    const key = verdict.kind === "verified" ? verdict.resolved.invoiceKey : verdict.partial.invoiceKey;
    if (key) {
      const orig = store.findLiveByKey(key);
      if (orig && orig.id !== id) {
        store.update(id, { status: "DUPLICATE", duplicateOf: orig.id, reviewReasons: ["Same vendor and invoice id as an earlier invoice"] });
        store.event(id, "duplicate", { of: orig.id, by: "vendor + invoice id", originalStatus: orig.status });
        await audit.publish("intake", { decision: "duplicate", invoiceKey: key, policyVersion: active.version });
        return;
      }
    }

    if (verdict.kind === "review") {
      const p = verdict.partial;
      store.update(id, {
        status: "REVIEW",
        reviewReasons: verdict.reasons,
        vendorId: verdict.vendor?.vendorId ?? null,
        invoiceId: p.invoiceId || null,
        amount: p.amount !== undefined ? p.amount.toString() : null,
        dueDate: p.dueDate ?? null,
        invoiceKey: p.invoiceKey ?? null,
      });
      store.event(id, "review", { reasons: verdict.reasons });
      await audit.publish("intake", { decision: "review", invoiceKey: p.invoiceKey ?? null, policyVersion: active.version });
      return;
    }

    const r = verdict.resolved;
    store.update(id, {
      status: "VERIFIED",
      vendorId: r.vendor.vendorId,
      invoiceId: r.invoiceId,
      amount: r.amount.toString(),
      dueDate: r.dueDate,
      invoiceKey: r.invoiceKey,
      reviewReasons: [],
    });
    store.event(id, "verified", { vendor: r.vendor.displayName, payTo: r.vendor.payoutAccountId, invoiceId: r.invoiceId });
    await audit.publish("intake", { decision: "verified", invoiceKey: r.invoiceKey, policyVersion: active.version });
  }

  /** Advance every open invoice one step. Failures are recorded per invoice and never skipped silently. */
  async tick(): Promise<void> {
    const { store, treasury } = this.d;
    for (const inv of store.listInvoices(["SWAP_SUBMITTED", "PAYMENT_SUBMITTED"])) {
      await this.step(inv, () => treasury.reconcile(inv));
    }
    for (const inv of store.listInvoices(["DISCOVERED"])) {
      await this.step(inv, () => this.classify(inv.id));
    }
    for (const inv of store.listInvoices(["VERIFIED"])) {
      await this.step(inv, () => treasury.reserve(inv));
    }
    for (const inv of store.listInvoices(["RESERVED", "SWAP_CONFIRMED"])) {
      await this.step(inv, async () => {
        const current = store.getInvoice(inv.id)!;
        if (current.status === "SWAP_CONFIRMED") return treasury.pay(current);
        const r = await treasury.fund(current);
        if (r === "paid_ready" || r === "swapped") await treasury.pay(store.getInvoice(inv.id)!);
      });
    }
  }

  private async step(inv: InvoiceRecord, fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.d.store.event(inv.id, "step_failed", { status: inv.status, error: message });
      console.error(`[${inv.id.slice(0, 8)} ${inv.status}] ${message}`);
    }
  }
}
