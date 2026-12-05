/**
 * Creates the agent (relayer) and demo vendor accounts, associates the stablecoin where needed,
 * and records the public ids in deployments/testnet.json. Idempotent: re-running reuses accounts.
 * The owner key is read from ~/.yourflow-owner/owner.env and only pays for setup.
 */
import { existsSync } from "node:fs";
import { TOKENS, formatUnits } from "@yourflow/core";
import { Mirror, associate, clientFor, createEcdsaAccount, createTopic, hashscan, loadOwner, loadSecretAccount } from "@yourflow/hedera";
import { readDeployments, writeDeployments, writeSecret } from "./lib/deployments.ts";

const mirror = new Mirror();
const owner = await loadOwner(mirror);
const client = clientFor(owner);
const d = readDeployments();
d.owner = owner.accountId.toString();
console.log(`owner ${d.owner}: ${formatUnits(await mirror.hbarBalance(d.owner), 8, 2)} HBAR`);

async function ensureAccount(name: "agent" | "vendor", hbar: number) {
  const path = `.secrets/${name}.env`;
  if (!existsSync(path)) {
    const acct = await createEcdsaAccount(client, hbar);
    writeSecret(path, `ACCOUNT_ID=${acct.accountId}\nPRIVATE_KEY=${acct.key.toStringRaw()}\n`);
    console.log(`created ${name} ${acct.accountId} with ${hbar} HBAR  ${hashscan.tx(acct.txId)}`);
    // Give the mirror node a moment to ingest the new account before reading it back.
    await new Promise((r) => setTimeout(r, 6_000));
  }
  return loadSecretAccount(name, mirror);
}

async function ensureAssociated(label: string, accountId: string, key: Parameters<typeof associate>[3]) {
  if ((await mirror.tokenBalance(accountId, TOKENS.USDC.id)) !== null) {
    console.log(`${label} ${accountId} already associated with USDC ${TOKENS.USDC.id}`);
    return;
  }
  const r = await associate(client, accountId, [TOKENS.USDC.id], key);
  if (!r.ok) throw new Error(`${label} association failed: ${r.status}`);
  console.log(`${label} ${accountId} associated with USDC ${TOKENS.USDC.id}  ${hashscan.tx(r.txId)}`);
}

const agent = await ensureAccount("agent", 25);
const vendor = await ensureAccount("vendor", 3);
d.agent = agent.accountId.toString();
d.vendor = vendor.accountId.toString();

await ensureAssociated("owner", d.owner, owner.key);
await ensureAssociated("vendor", d.vendor, vendor.key);

if (!d.auditTopic) {
  // Public audit log: anyone can read; only the agent key can write decisions to it.
  const t = await createTopic(client, "YourFlow treasury decisions (public audit log)", agent.key);
  d.auditTopic = t.topicId;
  console.log(`created audit topic ${t.topicId} (submit key: agent)  ${hashscan.tx(t.txId)}`);
}

writeDeployments(d);
console.log(`\nagent  ${d.agent}  ${hashscan.account(d.agent)}`);
console.log(`audit  ${d.auditTopic}  ${hashscan.topic(d.auditTopic)}`);
console.log(`vendor ${d.vendor}  ${hashscan.account(d.vendor)}`);
client.close();
