/**
 * Checks every prerequisite for the demo, in setup order, and says what to run next. Read-only:
 * mirror-node lookups and a Gmail label list. With --llm it also makes one small call to the
 * configured LLM to prove the key works (billed by the provider, a fraction of a cent).
 *
 *   pnpm preflight [--llm]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { TOKENS, addBps, formatUnits, parseUnits } from "@yourflow/core";
import { assertMandate } from "@yourflow/engine";
import { Mirror, OWNER_DIR, VaultClient, loadOwner, loadSecretAccount, quoteHbarForExactUsdc } from "@yourflow/hedera";
import { GmailPoller, authorizedClient } from "@yourflow/intake-gmail";
import { generateJson, providerFromEnv } from "@yourflow/llm";
import { TRUST_PATH, loadPolicyStore, readTrust } from "@yourflow/pq-auth";
import { AGENT_GMAIL_TOKEN, HEARTBEAT_KEY, assertReadOnlyGmail } from "../apps/agent/src/runtime.ts";
import { SEEDER_TOKEN } from "./lib/demo-mail.ts";
import { readDeployments } from "./lib/deployments.ts";

const mirror = new Mirror();
const d = readDeployments();
let failures = 0;
let firstFix: string | null = null;

async function check(name: string, fn: () => Promise<string | void> | string | void, fix?: string) {
  try {
    const detail = await fn();
    console.log(`✔ ${name}${detail ? `: ${detail}` : ""}`);
    return true;
  } catch (e) {
    failures++;
    firstFix ??= fix ?? null;
    console.log(`✘ ${name}: ${(e as Error).message}${fix ? `\n    fix: ${fix}` : ""}`);
    return false;
  }
}
const need = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(msg);
};
const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const hbar = (v: bigint) => `${formatUnits(v, 8, 2)} HBAR`;

console.log("Toolchain");
await check("Node 24+", () => {
  need(Number(process.versions.node.split(".")[0]) >= 24, `found ${process.versions.node}`);
  return process.versions.node;
}, "install Node 24");
await check("Foundry", () => execFileSync("forge", ["--version"], { encoding: "utf8" }).split("\n")[0], "install Foundry: https://getfoundry.sh");
await check("vault compiled", () => need(existsSync("contracts/out/YourFlowVault.sol/YourFlowVault.json"), "no build output"), "pnpm contracts:setup && pnpm contracts:build");

console.log("\nLLM");
await check(`provider ${process.env.LLM_PROVIDER || "anthropic"}`, async () => {
  need(existsSync(".env"), ".env missing");
  const p = providerFromEnv();
  if (!process.argv.includes("--llm")) return `${p.name}/${p.model} configured (add --llm to test a live call)`;
  const r = await generateJson(p, {
    task: "doctor",
    system: "Reply with the JSON the schema asks for.",
    user: "Return ok=true.",
    schema: z.object({ ok: z.boolean() }),
    effort: "low",
  });
  return `${r.provider}/${r.model} answered in ${r.ms} ms`;
}, "cp .env.example .env, then set LLM_PROVIDER and its key");

console.log("\nOwner keys (outside the repo)");
await check("Hedera owner key", async () => {
  const owner = await loadOwner(mirror);
  const bal = await mirror.hbarBalance(owner.accountId.toString());
  const left = d.vault ? "" : bal < parseUnits("350", 8) ? ` (setup needs about 300 HBAR; top up at portal.hedera.com)` : "";
  return `${owner.accountId} holds ${hbar(bal)}${left}`;
}, `create ${join(OWNER_DIR, "owner.env")} with OWNER_ACCOUNT_ID=0.0.x and OWNER_PRIVATE_KEY=...`);
await check("ML-DSA-44 owner key matches the pinned trust root", () => {
  const path = join(OWNER_DIR, "pq-owner.json");
  need(existsSync(path), `${path} missing`);
  const pub = JSON.parse(readFileSync(path, "utf8")).publicKey;
  need(readTrust().ownerPqPublicKey === pub, `${TRUST_PATH} pins a different key (a clone from another machine?)`);
}, "pnpm owner-cli pq-keygen   (on a new machine with an old trust.json: pnpm owner-cli pq-keygen --force, before signing any policy)");

console.log("\nHedera accounts and audit topic");
await check("agent account", async () => {
  const a = await loadSecretAccount("agent", mirror);
  const bal = await mirror.hbarBalance(a.accountId.toString());
  need(bal >= parseUnits("3", 8), `${a.accountId} has only ${hbar(bal)} for gas`);
  return `${a.accountId}, ${hbar(bal)} for gas`;
}, "pnpm bootstrap:hedera   (if it exists but is low on gas: pnpm owner-cli vault-reset)");
await check("vendor account associated with USDC", async () => {
  const v = await loadSecretAccount("vendor", mirror);
  const bal = await mirror.tokenBalance(v.accountId.toString(), TOKENS.USDC.id);
  need(bal !== null, `${v.accountId} is not associated with ${TOKENS.USDC.id}`);
  return `${v.accountId} holds ${usdc(bal!)}`;
}, "pnpm bootstrap:hedera");
await check("audit topic", async () => {
  need(d.auditTopic, "none in deployments/testnet.json");
  await mirror.get(`/topics/${d.auditTopic}`);
  return d.auditTopic;
}, "pnpm bootstrap:hedera");
await check("SaucerSwap spike (owner swap + vendor transfer)", () => {
  need(d.spike, "not run yet");
  return `swap ${d.spike!.swapTx}`;
}, "pnpm spike");

console.log("\nVault and signed policy");
const vaultOk = await check("vault deployed and associated with USDC", async () => {
  need(d.vault, "none in deployments/testnet.json");
  need((await mirror.tokenBalance(d.vault!, TOKENS.USDC.id)) !== null, `${d.vault} is not associated with USDC`);
  return d.vault;
}, "pnpm deploy:vault");
const policyOk = await check("signed policy verified and installed in the vault", async () => {
  need(d.vault, "no vault");
  need(existsSync("config/policy.json"), "config/policy.json missing (pnpm owner-cli policy-init)");
  const active = loadPolicyStore(d.vault!).requireActive();
  assertMandate(active, await new VaultClient(d.vault!, mirror).state());
  const hours = Math.round((active.expiresAt * 1000 - Date.now()) / 3_600_000);
  return `v${active.version}, expires in ${hours} h`;
}, "pnpm owner-cli policy-init && pnpm owner-cli policy-sign && pnpm owner-cli policy-activate state/policy-updates/vN.json");
if (vaultOk && policyOk) {
  await check("demo start state", async () => {
    const s = await new VaultClient(d.vault!, mirror).state();
    need(s.totalReserved === 0n, `${usdc(s.totalReserved)} still reserved`);
    need(s.stable === parseUnits("420", 6), `vault holds ${usdc(s.stable)}, the demo starts from 420 USDC`);
    const q = await quoteHbarForExactUsdc(mirror, parseUnits("80", 6));
    const maxIn = addBps(q.amountIn, 100);
    need(s.hbar >= maxIn, `vault holds ${hbar(s.hbar)}, covering 80 USDC needs up to ${hbar(maxIn)}`);
    return `420 USDC, nothing reserved, ${hbar(s.hbar)} (80 USDC costs ${hbar(q.amountIn)} now)`;
  }, "pnpm owner-cli vault-reset");
}

console.log("\nGmail");
await check("OAuth client", () => need(existsSync(process.env.GMAIL_OAUTH_CLIENT || ".secrets/gmail-oauth-client.json"), ".secrets/gmail-oauth-client.json missing"),
  "Google Cloud console: enable the Gmail API, consent screen in Testing with the test mailbox as a test user, create a Desktop OAuth client, save its JSON as .secrets/gmail-oauth-client.json");
await check("agent token is read-only and can see the label", async () => {
  assertReadOnlyGmail();
  const poller = new GmailPoller(authorizedClient(AGENT_GMAIL_TOKEN), process.env.GMAIL_LABEL || "Bills", { get: () => null, set: () => {} });
  const label = await poller.labelId();
  const me = (await poller.gmail.users.getProfile({ userId: "me" })).data.emailAddress;
  return `reads ${me}, label "${poller.labelName}" is ${label} (the seeder must use this same mailbox)`;
}, "pnpm gmail:auth agent   (then pnpm seed setup if the label is missing; tokens in Testing mode expire after 7 days)");
await check("seeder token", () => {
  need(existsSync(SEEDER_TOKEN), `${SEEDER_TOKEN} missing`);
  const scope = String(JSON.parse(readFileSync(SEEDER_TOKEN, "utf8")).scope ?? "");
  need(scope.includes("gmail.insert") && scope.includes("gmail.labels"), `scopes: ${scope || "(none)"}`);
}, "pnpm gmail:auth seeder");

console.log("\nRuntime");
await check("no `pnpm agent run` competing with the demo", async () => {
  if (!existsSync(process.env.YOURFLOW_DB || "state/yourflow.db")) return "no local database yet";
  const { Store } = await import("@yourflow/engine");
  const store = new Store();
  const beat = store.get(HEARTBEAT_KEY);
  store.db.close();
  need(!beat || Date.now() - Date.parse(beat) > 60_000, "the agent loop is running; stop it before `pnpm demo`");
});

console.log(failures ? `\n${failures} check(s) failed.${firstFix ? ` Start with: ${firstFix}` : ""}` : "\nAll checks passed: run `pnpm web`, then `pnpm demo`.");
process.exitCode = failures ? 1 : 0;
