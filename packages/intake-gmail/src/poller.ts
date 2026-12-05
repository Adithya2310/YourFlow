import { createHash } from "node:crypto";
import { google, type gmail_v1 } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import { extractText, getDocumentProxy } from "unpdf";
import type { SourceRef } from "@yourflow/core";

export interface InboundAttachment {
  filename: string;
  mimeType: string;
  text: string;
  sha256: string;
}

export interface FetchedMessage {
  source: SourceRef;
  subject: string;
  from: string;
  date: string;
  bodyText: string;
  attachments: InboundAttachment[];
}

export interface CursorStore {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

const header = (m: gmail_v1.Schema$Message, name: string) =>
  m.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";

const b64url = (s: string) => Buffer.from(s, "base64url");

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Reads ONLY the configured label with a read-only token. First run lists the label; later runs
 * use history.list from the saved historyId (cheap, incremental). A 404 means the historyId
 * expired, so it re-lists the label; already-processed message ids are skipped by the caller.
 */
export class GmailPoller {
  readonly gmail: gmail_v1.Gmail;
  #labelId: string | null = null;

  constructor(
    auth: OAuth2Client,
    readonly labelName: string,
    private readonly cursor: CursorStore,
  ) {
    this.gmail = google.gmail({ version: "v1", auth });
  }

  async labelId(): Promise<string> {
    if (this.#labelId) return this.#labelId;
    const res = await this.gmail.users.labels.list({ userId: "me" });
    const label = res.data.labels?.find((l) => l.name === this.labelName);
    if (!label?.id) throw new Error(`Gmail label "${this.labelName}" not found (the seeder creates it: \`pnpm seed --setup\`)`);
    this.#labelId = label.id;
    return label.id;
  }

  /** New message ids in the label since the last poll. */
  async poll(): Promise<string[]> {
    const labelId = await this.labelId();
    const start = this.cursor.get("gmail:historyId");
    if (!start) return this.fullSync(labelId);
    const ids = new Set<string>();
    let pageToken: string | undefined;
    let latest = start;
    try {
      do {
        const res = await this.gmail.users.history.list({
          userId: "me",
          startHistoryId: start,
          labelId,
          historyTypes: ["messageAdded", "labelAdded"],
          ...(pageToken ? { pageToken } : {}),
        });
        for (const h of res.data.history ?? []) {
          for (const a of h.messagesAdded ?? []) if (a.message?.labelIds?.includes(labelId) && a.message.id) ids.add(a.message.id);
          for (const a of h.labelsAdded ?? []) if (a.labelIds?.includes(labelId) && a.message?.id) ids.add(a.message.id);
        }
        if (res.data.historyId) latest = res.data.historyId;
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);
    } catch (e) {
      if ((e as { code?: number }).code === 404) return this.fullSync(labelId);
      throw e;
    }
    this.cursor.set("gmail:historyId", latest);
    return [...ids];
  }

  private async fullSync(labelId: string): Promise<string[]> {
    const profile = await this.gmail.users.getProfile({ userId: "me" });
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const res = await this.gmail.users.messages.list({ userId: "me", labelIds: [labelId], maxResults: 500, ...(pageToken ? { pageToken } : {}) });
      for (const m of res.data.messages ?? []) if (m.id) ids.push(m.id);
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    if (profile.data.historyId) this.cursor.set("gmail:historyId", profile.data.historyId);
    return ids.reverse(); // oldest first
  }

  async fetch(id: string): Promise<FetchedMessage> {
    const res = await this.gmail.users.messages.get({ userId: "me", id, format: "full" });
    const m = res.data;
    const plain: string[] = [];
    const html: string[] = [];
    const attachments: InboundAttachment[] = [];

    const walk = async (part: gmail_v1.Schema$MessagePart | undefined) => {
      if (!part) return;
      const mime = part.mimeType ?? "";
      if (part.filename && (part.body?.attachmentId || part.body?.data)) {
        const data = part.body.data
          ? b64url(part.body.data)
          : b64url(
              (await this.gmail.users.messages.attachments.get({ userId: "me", messageId: id, id: part.body.attachmentId! })).data.data ?? "",
            );
        const sha256 = createHash("sha256").update(data).digest("hex");
        let text = "";
        if (mime === "application/pdf" || part.filename.toLowerCase().endsWith(".pdf")) {
          const pdf = await getDocumentProxy(new Uint8Array(data));
          text = (await extractText(pdf, { mergePages: true })).text;
        } else if (mime.startsWith("text/")) {
          text = data.toString("utf8");
        }
        attachments.push({ filename: part.filename, mimeType: mime, text, sha256 });
      } else if (mime === "text/plain" && part.body?.data) {
        plain.push(b64url(part.body.data).toString("utf8"));
      } else if (mime === "text/html" && part.body?.data) {
        html.push(htmlToText(b64url(part.body.data).toString("utf8")));
      }
      for (const p of part.parts ?? []) await walk(p);
    };
    await walk(m.payload);

    const subject = header(m, "Subject");
    const from = header(m, "From");
    const date = header(m, "Date");
    const pdf = attachments.find((a) => a.mimeType === "application/pdf");
    return {
      source: {
        connector: "gmail",
        messageId: m.id!,
        rfc822MessageId: header(m, "Message-ID") || null,
        threadId: m.threadId ?? null,
        receivedAt: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : new Date().toISOString(),
        from,
        subject,
        attachmentSha256: pdf?.sha256 ?? null,
      },
      subject,
      from,
      date,
      // A message with only an HTML body is still read (as text); never both.
      bodyText: plain.length ? plain.join("\n") : html.join("\n"),
      attachments,
    };
  }
}
