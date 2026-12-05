/**
 * Inserts demo mail into the test mailbox's Bills label (demo-only seeder token).
 *   pnpm seed setup                 create the Bills label
 *   pnpm seed invoice [500] [5]     new invoice for <amount> USDC due in <days> days (PDF attached)
 *   pnpm seed payout-change         vendor asks to send money to a new wallet
 *   pnpm seed forward               the vendor re-sends the last invoice ("Fwd:"), same PDF
 */
import { DemoMail } from "./lib/demo-mail.ts";

const mail = new DemoMail();
const [cmd = "invoice", a1, a2] = process.argv.slice(2);

switch (cmd) {
  case "setup": {
    const { labelId, mailbox } = await mail.setup();
    console.log(`✔ label "${mail.labelName}" ready (${labelId}) in ${mailbox}`);
    break;
  }
  case "invoice": {
    const inv = await mail.invoice(Number(a1 ?? "500"), Number(a2 ?? "5"));
    console.log(`✔ inserted invoice ${inv.invoiceId} for ${inv.amount} USDC due ${inv.due} (gmail id ${inv.gmailId})`);
    break;
  }
  case "payout-change":
    console.log(`✔ inserted payout-change request (gmail id ${await mail.payoutChange()})`);
    break;
  case "forward":
    console.log(`✔ inserted forward of ${mail.last()?.invoiceId} (gmail id ${await mail.forward()})`);
    break;
  default:
    console.log("commands: setup | invoice [amount] [dueDays] | payout-change | forward");
}
