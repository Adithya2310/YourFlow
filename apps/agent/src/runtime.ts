/**
 * Wires the agent process. It reads ONLY: .env, .secrets/agent.env (relayer key with no
 * independent authority), the read-only Gmail token, public deployments, the pinned owner
 * ML-DSA public key, and the verified policy log. It never imports owner keys.
 */
import { existsSync, readFileSync } from "node:fs";
import { Engine, HcsAudit, Store, Treasury } from "@yourflow/engine";
import { Mirror, VaultClient, clientFor, loadSecretAccount } from "@yourflow/hedera";
import { AGENT_SCOPES, GmailPoller, authorizedClient } from "@yourflow/intake-gmail";
import { providerFromEnv } from "@yourflow/llm";
import { type ActivePolicy, loadPolicyStore } from "@yourflow/pq-auth";

export const AGENT_GMAIL_TOKEN = ".secrets/gmail-agent-token.json";

if (existsSync(".env")) process.loadEnvFile(".env");

export function readDeployments(): { vault: string; auditTopic: string; vendor?: string; agent?: string } {
  const d = existsSync("deployments/testnet.json") ? JSON.parse(readFileSync("deployments/testnet.json", "utf8")) : {};
  if (!d.vault) throw new Error("no vault deployed: run `pnpm deploy:vault`");
  if (!d.auditTopic) throw new Error("no audit topic: run `pnpm bootstrap:hedera`");
  return d;
}

/** The agent must only ever hold read-only Gmail access. Refuse to start otherwise. */
export function assertReadOnlyGmail(tokenPath = AGENT_GMAIL_TOKEN) {
  const t = JSON.parse(readFileSync(tokenPath, "utf8")) as { scope?: string };
  const scopes = (t.scope ?? "").split(/\s+/).filter(Boolean);
  if (scopes.length !== 1 || scopes[0] !== AGENT_SCOPES[0]) {
    throw new Error(`agent Gmail token must have exactly ${AGENT_SCOPES[0]}, has: ${scopes.join(" ") || "(none)"}`);
  }
}

export async function createRuntime(opts: { gmail: boolean }) {
  const d = readDeployments();
  const mirror = new Mirror();
  const agent = await loadSecretAccount("agent", mirror);
  const agentClient = clientFor(agent);
  const store = new Store();
  const vault = new VaultClient(d.vault, mirror);
  const llm = providerFromEnv();
  const audit = new HcsAudit(agentClient, d.auditTopic);

  // Re-verified from the pinned key on every call: a new owner activation is picked up immediately,
  // and a tampered log or an expired policy stops the agent (fail closed).
  const policy = (): ActivePolicy => loadPolicyStore(d.vault).requireActive();

  const treasury = new Treasury({ store, vault, mirror, agentClient, agentEvm: agent.evmAddress, llm, audit, policy });
  const engine = new Engine({ store, llm, treasury, audit, policy });

  let poller: GmailPoller | null = null;
  if (opts.gmail) {
    assertReadOnlyGmail();
    poller = new GmailPoller(authorizedClient(AGENT_GMAIL_TOKEN), process.env.GMAIL_LABEL || "Bills", store);
  }
  return { d, mirror, agent, agentClient, store, vault, llm, audit, policy, treasury, engine, poller };
}
