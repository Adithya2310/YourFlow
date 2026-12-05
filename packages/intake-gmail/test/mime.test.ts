import { describe, expect, it } from "vitest";
import { extractText, getDocumentProxy } from "unpdf";
import { buildMime, invoicePdf } from "../src/seed.ts";

describe("demo invoice fixtures", () => {
  it("generates a PDF whose text the intake can read", async () => {
    const pdf = await invoicePdf({
      vendorName: "Acme Cloud Hosting",
      vendorAddress: "1 Example Way",
      invoiceId: "INV-20261205-TEST",
      issueDate: "2026-12-05",
      dueDate: "2026-12-10",
      billTo: "YourFlow Demo Team",
      lines: [{ description: "Managed Kubernetes, Nov 2026", amount: "500.00" }],
      total: "500.00",
      currency: "USDC",
      paymentNote: "Pay to the account on file.",
    });
    const { text } = await extractText(await getDocumentProxy(pdf), { mergePages: true });
    expect(text).toContain("INV-20261205-TEST");
    expect(text).toContain("500.00 USDC");
  });

  it("builds a multipart message with the attachment", () => {
    const raw = buildMime({
      from: "Acme <billing@acmecloud.example>",
      to: "ops@example.com",
      subject: "Invoice",
      date: new Date("2026-12-05T10:00:00Z"),
      text: "hello",
      attachments: [{ filename: "inv.pdf", mimeType: "application/pdf", data: new Uint8Array([1, 2, 3]) }],
    });
    expect(raw).toMatch(/Content-Type: multipart\/mixed; boundary="yf-/);
    expect(raw).toContain('filename="inv.pdf"');
    expect(raw).toContain("Message-ID: <");
  });
});
