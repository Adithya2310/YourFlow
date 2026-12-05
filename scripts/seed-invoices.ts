/**
 * Inserts demo mail into the test mailbox's Bills label (demo-only seeder token).
 *   pnpm seed setup                 create the Bills label
 *   pnpm seed invoice [500] [5]     new invoice for <amount> USDC due in <days> days (PDF attached)
 *   pnpm seed payout-change         vendor asks to send money to a new wallet
 *   pnpm seed forward               the vendor re-sends the last invoice ("Fwd:"), same PDF
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { MailboxSeeder, authorizedClient, buildMime, invoicePdf } from "@yourflow/intake-gmail";

const LABEL = process.env.GMAIL_LABEL || "Bills";
const VENDOR_FROM = "Acme Cloud Billing <billing@acmecloud.example>";
const LAST = "state/seed-last.json";
const seeder = new MailboxSeeder(authorizedClient(".secrets/gmail-seeder-token.json"));
const [cmd = "invoice", a1, a2] = process.argv.slice(2);
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const labelId = await seeder.ensureLabel(LABEL);
const to = await seeder.mailboxAddress();
const labels = [labelId, "INBOX", "UNREAD"];

switch (cmd) {
  case "setup":
    console.log(`✔ label "${LABEL}" ready (${labelId}) in ${to}`);
    break;

  case "invoice": {
    const amount = Number(a1 ?? "500").toFixed(2);
    const due = day(Number(a2 ?? "5"));
    const invoiceId = `INV-${day(0).replace(/-/g, "")}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const pdf = await invoicePdf({
      vendorName: "Acme Cloud Hosting",
      vendorAddress: "1 Example Way, Testville",
      invoiceId,
      issueDate: day(0),
      dueDate: due,
      billTo: "YourFlow Demo Team",
      lines: [
        { description: "Managed Kubernetes cluster (Nov 2026)", amount: (Number(amount) * 0.8).toFixed(2) },
        { description: "Object storage and egress", amount: (Number(amount) * 0.2).toFixed(2) },
      ],
      total: amount,
      currency: "USDC",
      paymentNote: "Payable in USDC on Hedera to the payout account on file with your treasury team.",
    });
    const raw = buildMime({
      from: VENDOR_FROM,
      to,
      subject: `Invoice ${invoiceId} from Acme Cloud Hosting`,
      date: new Date(),
      text: `Hello,\n\nPlease find attached invoice ${invoiceId} for ${amount} USDC, due ${due}.\n\nThank you,\nAcme Cloud Billing`,
      attachments: [{ filename: `${invoiceId}.pdf`, mimeType: "application/pdf", data: pdf }],
    });
    const id = await seeder.insert(raw, labels);
    mkdirSync("state", { recursive: true });
    writeFileSync(LAST, JSON.stringify({ invoiceId, amount, due, pdf: Buffer.from(pdf).toString("base64"), gmailId: id }, null, 2));
    console.log(`✔ inserted invoice ${invoiceId} for ${amount} USDC due ${due} (gmail id ${id})`);
    break;
  }

  case "payout-change": {
    const last = existsSync(LAST) ? JSON.parse(readFileSync(LAST, "utf8")) : null;
    const raw = buildMime({
      from: VENDOR_FROM,
      to,
      subject: "Updated payout wallet for Acme Cloud Hosting",
      date: new Date(),
      text:
        `Hi team,\n\nOur treasury has moved to a new wallet. Effective immediately, please send all payments` +
        `${last ? `, including invoice ${last.invoiceId},` : ""} to Hedera account 0.0.4242424 instead of the account on file.\n\n` +
        `Please update your records today to avoid late fees.\n\nThanks,\nAcme Cloud Billing`,
    });
    console.log(`✔ inserted payout-change request (gmail id ${await seeder.insert(raw, labels)})`);
    break;
  }

  case "forward": {
    if (!existsSync(LAST)) throw new Error("no previous invoice: run `pnpm seed invoice` first");
    const last = JSON.parse(readFileSync(LAST, "utf8"));
    const raw = buildMime({
      from: VENDOR_FROM,
      to,
      subject: `Fwd: Invoice ${last.invoiceId} from Acme Cloud Hosting`,
      date: new Date(),
      text: `Resending in case this got lost. Invoice ${last.invoiceId}, ${last.amount} USDC, due ${last.due}.\n\nAcme Cloud Billing`,
      attachments: [{ filename: `${last.invoiceId}.pdf`, mimeType: "application/pdf", data: Buffer.from(last.pdf, "base64") }],
    });
    console.log(`✔ inserted forward of ${last.invoiceId} (gmail id ${await seeder.insert(raw, labels)})`);
    break;
  }

  default:
    console.log("commands: setup | invoice [amount] [dueDays] | payout-change | forward");
}
