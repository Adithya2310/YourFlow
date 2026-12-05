import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ExtractedInvoice, InvoiceRecord, InvoiceStatus, SourceRef } from "@yourflow/core";

const SCHEMA = `
create table if not exists invoices (
  id text primary key,
  status text not null,
  source_json text not null,
  -- Private, local only: the untrusted message text, kept so extraction can be retried.
  message_json text,
  extracted_json text,
  vendor_id text,
  invoice_id text,
  amount text,
  due_date text,
  invoice_key text,
  review_reasons_json text not null default '[]',
  reserve_tx text,
  swap_tx text,
  payment_tx text,
  duplicate_of text,
  policy_version integer,
  llm_provider text,
  llm_model text,
  created_at text not null,
  updated_at text not null
);
-- One live record per vendor + invoice id: the dedupe guarantee (duplicates point at the original).
create unique index if not exists invoices_key_live on invoices(invoice_key) where duplicate_of is null and invoice_key is not null;
create table if not exists processed_messages (
  connector text not null,
  message_id text not null,
  invoice_id text,
  processed_at text not null,
  primary key (connector, message_id)
);
create table if not exists events (
  id integer primary key autoincrement,
  ts text not null,
  invoice_id text,
  kind text not null,
  detail_json text not null
);
create table if not exists trades (
  id text primary key,
  ts text not null,
  kind text not null,
  amount_in text not null,
  status text not null,
  reason text not null,
  onchain_check text
);
create table if not exists kv (k text primary key, v text not null);
`;

export interface EventRow {
  id: number;
  ts: string;
  invoice_id: string | null;
  kind: string;
  detail: Record<string, unknown>;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path = process.env.YOURFLOW_DB || "state/yourflow.db") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal; pragma busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  // ------------------------------------------------------------------ messages

  isProcessed(connector: string, messageId: string): boolean {
    return !!this.db.prepare("select 1 from processed_messages where connector = ? and message_id = ?").get(connector, messageId);
  }

  /** The invoice record a processed message produced, if any. */
  invoiceForMessage(connector: string, messageId: string): InvoiceRecord | null {
    const row = this.db
      .prepare("select invoice_id from processed_messages where connector = ? and message_id = ?")
      .get(connector, messageId) as { invoice_id: string | null } | undefined;
    return row?.invoice_id ? this.getInvoice(row.invoice_id) : null;
  }

  markProcessed(connector: string, messageId: string, invoiceId: string | null) {
    this.db
      .prepare("insert or ignore into processed_messages(connector, message_id, invoice_id, processed_at) values (?,?,?,?)")
      .run(connector, messageId, invoiceId, new Date().toISOString());
  }

  // ------------------------------------------------------------------ invoices

  createInvoice(source: SourceRef, message: unknown): InvoiceRecord {
    const now = new Date().toISOString();
    const id = randomUUID();
    this.db
      .prepare("insert into invoices(id, status, source_json, message_json, created_at, updated_at) values (?,?,?,?,?,?)")
      .run(id, "DISCOVERED", JSON.stringify(source), JSON.stringify(message), now, now);
    this.event(id, "discovered", { connector: source.connector, subject: source.subject, from: source.from });
    return this.getInvoice(id)!;
  }

  getInvoice(id: string): InvoiceRecord | null {
    const row = this.db.prepare("select * from invoices where id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : null;
  }

  message<T>(id: string): T | null {
    const row = this.db.prepare("select message_json from invoices where id = ?").get(id) as { message_json: string | null } | undefined;
    return row?.message_json ? (JSON.parse(row.message_json) as T) : null;
  }

  findLiveByKey(invoiceKey: string): InvoiceRecord | null {
    const row = this.db
      .prepare("select * from invoices where invoice_key = ? and duplicate_of is null")
      .get(invoiceKey) as Record<string, unknown> | undefined;
    return row ? toRecord(row) : null;
  }

  findByAttachmentHash(sha256: string, excludeId: string): InvoiceRecord | null {
    const rows = this.db
      .prepare("select * from invoices where id != ? and duplicate_of is null and status not in ('IGNORED') order by created_at")
      .all(excludeId) as Record<string, unknown>[];
    const hit = rows.map(toRecord).find((r) => r.source.attachmentSha256 === sha256);
    return hit ?? null;
  }

  listInvoices(statuses?: InvoiceStatus[]): InvoiceRecord[] {
    const rows = (
      statuses?.length
        ? this.db.prepare(`select * from invoices where status in (${statuses.map(() => "?").join(",")}) order by created_at`).all(...statuses)
        : this.db.prepare("select * from invoices order by created_at").all()
    ) as Record<string, unknown>[];
    return rows.map(toRecord);
  }

  update(
    id: string,
    patch: Partial<{
      status: InvoiceStatus;
      extracted: ExtractedInvoice;
      vendorId: string | null;
      invoiceId: string | null;
      amount: string | null;
      dueDate: string | null;
      invoiceKey: string | null;
      reviewReasons: string[];
      reserveTxId: string;
      swapTxId: string;
      paymentTxId: string;
      duplicateOf: string;
      policyVersion: number;
      llmProvider: string;
      llmModel: string;
    }>,
  ) {
    const cols: Record<string, unknown> = {
      status: patch.status,
      extracted_json: patch.extracted ? JSON.stringify(patch.extracted) : undefined,
      vendor_id: patch.vendorId,
      invoice_id: patch.invoiceId,
      amount: patch.amount,
      due_date: patch.dueDate,
      invoice_key: patch.invoiceKey,
      review_reasons_json: patch.reviewReasons ? JSON.stringify(patch.reviewReasons) : undefined,
      reserve_tx: patch.reserveTxId,
      swap_tx: patch.swapTxId,
      payment_tx: patch.paymentTxId,
      duplicate_of: patch.duplicateOf,
      policy_version: patch.policyVersion,
      llm_provider: patch.llmProvider,
      llm_model: patch.llmModel,
    };
    const set = Object.entries(cols).filter(([, v]) => v !== undefined);
    if (!set.length) return;
    this.db
      .prepare(`update invoices set ${set.map(([k]) => `${k} = ?`).join(", ")}, updated_at = ? where id = ?`)
      .run(...(set.map(([, v]) => v) as (string | number | null)[]), new Date().toISOString(), id);
  }

  // ------------------------------------------------------------------ events / trades / kv

  event(invoiceId: string | null, kind: string, detail: Record<string, unknown> = {}) {
    this.db
      .prepare("insert into events(ts, invoice_id, kind, detail_json) values (?,?,?,?)")
      .run(new Date().toISOString(), invoiceId, kind, JSON.stringify(detail, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  }

  events(limit = 200, invoiceId?: string): EventRow[] {
    const rows = (
      invoiceId
        ? this.db.prepare("select * from events where invoice_id = ? order by id desc limit ?").all(invoiceId, limit)
        : this.db.prepare("select * from events order by id desc limit ?").all(limit)
    ) as { id: number; ts: string; invoice_id: string | null; kind: string; detail_json: string }[];
    return rows.map((r) => ({ id: r.id, ts: r.ts, invoice_id: r.invoice_id, kind: r.kind, detail: JSON.parse(r.detail_json) }));
  }

  recordTrade(t: { kind: string; amountIn: bigint; status: "BLOCKED" | "EXECUTED"; reason: string; onchainCheck?: string }) {
    this.db
      .prepare("insert into trades(id, ts, kind, amount_in, status, reason, onchain_check) values (?,?,?,?,?,?,?)")
      .run(randomUUID(), new Date().toISOString(), t.kind, t.amountIn.toString(), t.status, t.reason, t.onchainCheck ?? null);
  }

  trades(limit = 50) {
    return this.db.prepare("select * from trades order by ts desc limit ?").all(limit) as {
      id: string;
      ts: string;
      kind: string;
      amount_in: string;
      status: string;
      reason: string;
      onchain_check: string | null;
    }[];
  }

  get(k: string): string | null {
    return (this.db.prepare("select v from kv where k = ?").get(k) as { v: string } | undefined)?.v ?? null;
  }

  set(k: string, v: string) {
    this.db.prepare("insert into kv(k, v) values (?, ?) on conflict(k) do update set v = excluded.v").run(k, v);
  }
}

function toRecord(r: Record<string, unknown>): InvoiceRecord & { llmProvider: string | null; llmModel: string | null } {
  return {
    id: r.id as string,
    status: r.status as InvoiceStatus,
    source: JSON.parse(r.source_json as string),
    extracted: r.extracted_json ? JSON.parse(r.extracted_json as string) : null,
    vendorId: (r.vendor_id as string) ?? null,
    invoiceId: (r.invoice_id as string) ?? null,
    amount: (r.amount as string) ?? null,
    dueDate: (r.due_date as string) ?? null,
    invoiceKey: (r.invoice_key as string) ?? null,
    reviewReasons: JSON.parse((r.review_reasons_json as string) ?? "[]"),
    reserveTxId: (r.reserve_tx as string) ?? null,
    swapTxId: (r.swap_tx as string) ?? null,
    paymentTxId: (r.payment_tx as string) ?? null,
    duplicateOf: (r.duplicate_of as string) ?? null,
    policyVersion: (r.policy_version as number) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    llmProvider: (r.llm_provider as string) ?? null,
    llmModel: (r.llm_model as string) ?? null,
  };
}
