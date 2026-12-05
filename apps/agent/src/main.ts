/**
 *   pnpm agent run              poll Gmail + advance invoices forever
 *   pnpm agent once             one poll + one tick
 *   pnpm agent tick             advance invoices without polling Gmail
 *   pnpm agent propose-buy 100  a trading proposal: buy HBAR with N USDC (checked against reservations)
 *   pnpm agent status           vault + invoices summary
 */
import { formatUnits, parseUnits } from "@yourflow/core";
import { HEARTBEAT_KEY, type Runtime, createRuntime, pollGmail } from "./runtime.ts";

const [cmd = "run", arg] = process.argv.slice(2);

function printStatus(rt: Runtime) {
  for (const inv of rt.store.listInvoices()) {
    const amt = inv.amount ? `${formatUnits(BigInt(inv.amount), 6)} USDC` : "-";
    console.log(`${inv.status.padEnd(18)} ${amt.padStart(14)}  ${inv.invoiceId ?? ""}  ${inv.source.subject}`);
  }
}

switch (cmd) {
  case "run":
  case "once":
  case "tick": {
    const rt = await createRuntime({ gmail: cmd !== "tick" });
    console.log(`YourFlow agent ${rt.agent.accountId} | vault ${rt.d.vault} | LLM ${rt.llm.name}/${rt.llm.model} | audit topic ${rt.d.auditTopic}`);
    const every = Number(process.env.GMAIL_POLL_SECONDS || 15) * 1000;
    do {
      if (cmd === "run") rt.store.set(HEARTBEAT_KEY, new Date().toISOString());
      try {
        await pollGmail(rt);
        await rt.engine.tick();
      } catch (err) {
        // e.g. no valid policy: fail closed, keep polling so a new owner activation is picked up.
        rt.store.event(null, "loop_error", { error: (err as Error).message });
        console.error(`✘ ${(err as Error).message}`);
      }
      if (cmd !== "run") break;
      await new Promise((r) => setTimeout(r, every));
    } while (true);
    printStatus(rt);
    rt.agentClient.close();
    break;
  }
  case "propose-buy": {
    const rt = await createRuntime({ gmail: false });
    const amount = parseUnits(arg ?? "100", 6);
    const r = await rt.treasury.proposeBuy(amount, "opportunistic HBAR buy");
    if (r.blocked) console.log(`⛔ buy of ${formatUnits(amount, 6)} USDC BLOCKED: ${r.reasons.join("; ")} | on-chain: ${r.onchain}`);
    else console.log(`buy executed: ${r.txId} ok=${r.ok}`);
    rt.agentClient.close();
    break;
  }
  case "status": {
    const rt = await createRuntime({ gmail: false });
    const s = await rt.vault.state();
    console.log(`vault ${rt.d.vault}: USDC ${formatUnits(s.stable, 6)} | reserved ${formatUnits(s.totalReserved, 6)} | shortfall ${formatUnits(s.shortfall, 6)} | HBAR ${formatUnits(s.hbar, 8, 4)} | mandate v${s.policyVersion}`);
    printStatus(rt);
    rt.agentClient.close();
    break;
  }
  default:
    console.log("commands: run | once | tick | propose-buy <usdc> | status");
}
