import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OAuth2Client } from "google-auth-library";
import { GmailPoller } from "../src/poller.ts";
import { invoicePdf } from "../src/seed.ts";

// Test double for the Gmail REST client: responses use the shapes users.messages.get(format=full),
// attachments.get, history.list and messages.list return.
function stubPoller(gmail: Record<string, unknown>) {
  const kv = new Map<string, string>();
  const poller = new GmailPoller(new OAuth2Client(), "Bills", { get: (k) => kv.get(k) ?? null, set: (k, v) => void kv.set(k, v) });
  Object.defineProperty(poller, "gmail", { value: { users: gmail } });
  return { poller, kv };
}
const b64url = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const labels = { list: async () => ({ data: { labels: [{ id: "Label_7", name: "Bills" }, { id: "INBOX", name: "INBOX" }] } }) };

describe("Gmail poller", () => {
  it("lists the label on first run, then reads only new history for that label", async () => {
    const { poller, kv } = stubPoller({
      labels,
      getProfile: async () => ({ data: { historyId: "100" } }),
      messages: { list: async () => ({ data: { messages: [{ id: "m2" }, { id: "m1" }] } }) },
      history: {
        list: async (q: { startHistoryId: string; labelId: string }) => {
          expect(q).toMatchObject({ startHistoryId: "100", labelId: "Label_7" });
          return {
            data: {
              historyId: "120",
              history: [
                { messagesAdded: [{ message: { id: "m3", labelIds: ["Label_7", "INBOX"] } }, { message: { id: "x", labelIds: ["INBOX"] } }] },
                { labelsAdded: [{ message: { id: "m1" }, labelIds: ["Label_7"] }] },
              ],
            },
          };
        },
      },
    });
    expect(await poller.poll()).toEqual(["m1", "m2"]); // oldest first
    expect(kv.get("gmail:historyId")).toBe("100");
    expect(await poller.poll()).toEqual(["m3", "m1"]); // m1 re-labelled: the caller skips processed ids
    expect(kv.get("gmail:historyId")).toBe("120");
  });

  it("reads headers, the text body and the PDF attachment's text and hash", async () => {
    const pdf = await invoicePdf({
      vendorName: "Acme Cloud Hosting",
      vendorAddress: "1 Example Way",
      invoiceId: "INV-20261205-ABCD",
      issueDate: "2026-12-05",
      dueDate: "2026-12-07",
      billTo: "YourFlow Demo Team",
      lines: [{ description: "Managed Kubernetes", amount: "500.00" }],
      total: "500.00",
      currency: "USDC",
      paymentNote: "Pay to the account on file.",
    });
    const { poller } = stubPoller({
      labels,
      messages: {
        get: async () => ({
          data: {
            id: "m1",
            threadId: "t1",
            internalDate: String(Date.parse("2026-12-05T10:00:00Z")),
            payload: {
              mimeType: "multipart/mixed",
              headers: [
                { name: "Subject", value: "Invoice INV-20261205-ABCD from Acme Cloud Hosting" },
                { name: "From", value: "Acme Cloud Billing <billing@acmecloud.example>" },
                { name: "Date", value: "Sat, 05 Dec 2026 10:00:00 +0000" },
                { name: "Message-ID", value: "<abc@acmecloud.example>" },
              ],
              parts: [
                {
                  mimeType: "multipart/alternative",
                  parts: [
                    { mimeType: "text/plain", body: { data: b64url("Please find attached invoice INV-20261205-ABCD.") } },
                    { mimeType: "text/html", body: { data: b64url("<p>Please find attached</p>") } },
                  ],
                },
                { mimeType: "application/pdf", filename: "INV-20261205-ABCD.pdf", body: { attachmentId: "att1", size: pdf.length } },
              ],
            },
          },
        }),
        attachments: { get: async (q: { id: string }) => (expect(q.id).toBe("att1"), { data: { data: b64url(pdf) } }) },
      },
    });
    const m = await poller.fetch("m1");
    expect(m.subject).toBe("Invoice INV-20261205-ABCD from Acme Cloud Hosting");
    expect(m.from).toBe("Acme Cloud Billing <billing@acmecloud.example>");
    expect(m.bodyText).toBe("Please find attached invoice INV-20261205-ABCD."); // plain text wins over HTML
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]!.text).toContain("INV-20261205-ABCD");
    expect(m.attachments[0]!.text).toContain("500.00 USDC");
    const sha = createHash("sha256").update(pdf).digest("hex");
    expect(m.attachments[0]!.sha256).toBe(sha);
    expect(m.source).toMatchObject({
      connector: "gmail",
      messageId: "m1",
      rfc822MessageId: "<abc@acmecloud.example>",
      receivedAt: "2026-12-05T10:00:00.000Z",
      attachmentSha256: sha,
    });
  });
});
