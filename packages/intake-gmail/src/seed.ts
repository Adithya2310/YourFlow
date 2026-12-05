import { randomBytes } from "node:crypto";
import { google, type gmail_v1 } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export interface InvoicePdfInput {
  vendorName: string;
  vendorAddress: string;
  invoiceId: string;
  issueDate: string;
  dueDate: string;
  billTo: string;
  lines: { description: string; amount: string }[];
  total: string;
  currency: string;
  paymentNote: string;
}

/** A real, text-extractable PDF invoice. */
export async function invoicePdf(x: InvoicePdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Invoice ${x.invoiceId}`);
  doc.setProducer("YourFlow demo seeder");
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let y = 790;
  const text = (s: string, size = 11, f = font, x0 = 50) => {
    page.drawText(s, { x: x0, y, size, font: f, color: rgb(0.1, 0.1, 0.12) });
  };
  text(x.vendorName, 18, bold);
  y -= 18;
  text(x.vendorAddress, 10);
  y -= 40;
  text("INVOICE", 22, bold);
  y -= 28;
  for (const [k, v] of [
    ["Invoice number", x.invoiceId],
    ["Issue date", x.issueDate],
    ["Due date", x.dueDate],
    ["Bill to", x.billTo],
  ] as const) {
    text(`${k}:`, 11, bold);
    text(v, 11, font, 170);
    y -= 18;
  }
  y -= 20;
  text("Description", 11, bold);
  text(`Amount (${x.currency})`, 11, bold, 420);
  y -= 8;
  page.drawLine({ start: { x: 50, y }, end: { x: 545, y }, thickness: 0.5 });
  y -= 18;
  for (const l of x.lines) {
    text(l.description);
    text(l.amount, 11, font, 420);
    y -= 18;
  }
  y -= 6;
  page.drawLine({ start: { x: 50, y }, end: { x: 545, y }, thickness: 0.5 });
  y -= 20;
  text("Total due", 12, bold);
  text(`${x.total} ${x.currency}`, 12, bold, 420);
  y -= 40;
  text(x.paymentNote, 10);
  return doc.save();
}

export interface MimeInput {
  from: string;
  to: string;
  subject: string;
  date: Date;
  text: string;
  messageId?: string;
  inReplyTo?: string;
  attachments?: { filename: string; mimeType: string; data: Uint8Array }[];
}

/** RFC 5322 message with an optional multipart/mixed PDF attachment. */
export function buildMime(m: MimeInput): string {
  const boundary = `yf-${randomBytes(12).toString("hex")}`;
  const msgId = m.messageId ?? `<${randomBytes(12).toString("hex")}@yourflow.demo>`;
  const head = [
    `From: ${m.from}`,
    `To: ${m.to}`,
    `Subject: ${m.subject}`,
    `Date: ${m.date.toUTCString()}`,
    `Message-ID: ${msgId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`, `References: ${m.inReplyTo}`] : []),
    "MIME-Version: 1.0",
  ];
  const wrap = (b64: string) => b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
  if (!m.attachments?.length) {
    return [...head, 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", wrap(Buffer.from(m.text).toString("base64"))].join("\r\n");
  }
  const parts = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrap(Buffer.from(m.text).toString("base64")),
  ];
  for (const a of m.attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${a.mimeType}; name="${a.filename}"`,
      `Content-Disposition: attachment; filename="${a.filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrap(Buffer.from(a.data).toString("base64")),
    );
  }
  parts.push(`--${boundary}--`, "");
  return [...head, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", ...parts].join("\r\n");
}

/** Demo-only writer for the test mailbox (gmail.insert + gmail.labels). The agent never gets this token. */
/**
 * Demo mail writer. Its token holds only gmail.insert + gmail.labels: it can add messages and
 * labels but cannot read anything, including users.getProfile, so it never looks up the address.
 */
export class MailboxSeeder {
  readonly gmail: gmail_v1.Gmail;

  constructor(auth: OAuth2Client) {
    this.gmail = google.gmail({ version: "v1", auth });
  }

  async ensureLabel(name: string): Promise<string> {
    const list = await this.gmail.users.labels.list({ userId: "me" });
    const found = list.data.labels?.find((l) => l.name === name);
    if (found?.id) return found.id;
    const created = await this.gmail.users.labels.create({
      userId: "me",
      requestBody: { name, labelListVisibility: "labelShow", messageListVisibility: "show" },
    });
    return created.data.id!;
  }

  /** Inserts into the mailbox like IMAP APPEND (no sending), already labelled. */
  async insert(raw: string, labelIds: string[]) {
    const res = await this.gmail.users.messages.insert({
      userId: "me",
      internalDateSource: "dateHeader",
      requestBody: { raw: Buffer.from(raw).toString("base64url"), labelIds },
    });
    return res.data.id!;
  }
}
