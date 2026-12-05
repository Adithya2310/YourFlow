import "server-only";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { InvoiceRecord } from "@yourflow/core";
import { Store } from "@yourflow/engine/db";
import { Mirror, VaultClient, type VaultState } from "@yourflow/hedera";
import { loadPolicyStore, type ActivePolicy } from "@yourflow/pq-auth";

/** The dashboard runs from apps/web; all state lives at the repo root. */
const ROOT = process.env.YOURFLOW_ROOT || resolve(process.cwd(), "../..");
const at = (p: string) => resolve(ROOT, p);

export interface Deployments {
  owner?: string;
  agent?: string;
  vendor?: string;
  vault?: string;
  auditTopic?: string;
}

export interface AuditMessage {
  seq: number;
  at: string;
  kind: string;
  body: Record<string, unknown>;
}

export interface Snapshot {
  deployments: Deployments;
  vault: VaultState | null;
  vaultError: string | null;
  policy: ActivePolicy | null;
  policyError: string | null;
  highestVersion: number;
  invoices: (InvoiceRecord & { llmProvider?: string | null; llmModel?: string | null })[];
  events: ReturnType<Store["events"]>;
  trades: ReturnType<Store["trades"]>;
  audit: AuditMessage[];
  fetchedAt: string;
}

function readDeployments(): Deployments {
  const p = at("deployments/testnet.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Deployments) : {};
}

async function readAudit(mirror: Mirror, topic: string): Promise<AuditMessage[]> {
  const r = await mirror.get<{ messages: { sequence_number: number; consensus_timestamp: string; message: string }[] }>(
    `/topics/${topic}/messages?order=desc&limit=12`,
  );
  return r.messages.map((m) => {
    const body = JSON.parse(Buffer.from(m.message, "base64").toString("utf8")) as Record<string, unknown>;
    return {
      seq: m.sequence_number,
      at: new Date(Number(m.consensus_timestamp.split(".")[0]) * 1000).toISOString(),
      kind: String(body.kind ?? "message"),
      body,
    };
  });
}

export async function snapshot(): Promise<Snapshot> {
  const deployments = readDeployments();
  const mirror = new Mirror();
  const dbPath = at(process.env.YOURFLOW_DB || "state/yourflow.db");
  const store = existsSync(dbPath) ? new Store(dbPath) : null;

  let vault: VaultState | null = null;
  let vaultError: string | null = null;
  let policy: ActivePolicy | null = null;
  let policyError: string | null = null;
  let highestVersion = 0;
  let audit: AuditMessage[] = [];

  if (deployments.vault) {
    const [v, a] = await Promise.allSettled([
      new VaultClient(deployments.vault, mirror).state(),
      deployments.auditTopic ? readAudit(mirror, deployments.auditTopic) : Promise.resolve([]),
    ]);
    if (v.status === "fulfilled") vault = v.value;
    else vaultError = (v.reason as Error).message;
    if (a.status === "fulfilled") audit = a.value;
    try {
      const ps = loadPolicyStore(deployments.vault, { trustPath: at("config/trust.json"), logPath: at("state/policy-log.json") });
      highestVersion = ps.highestVersion;
      policy = ps.active();
      if (!policy) policyError = highestVersion ? "The last signed policy has expired." : "No signed policy has been activated yet.";
    } catch (e) {
      policyError = (e as Error).message;
    }
  } else {
    vaultError = "No vault deployed yet. Run pnpm deploy:vault.";
  }

  const snap: Snapshot = {
    deployments,
    vault,
    vaultError,
    policy,
    policyError,
    highestVersion,
    invoices: store ? store.listInvoices().reverse() : [],
    events: store ? store.events(60) : [],
    trades: store ? store.trades(10) : [],
    audit,
    fetchedAt: new Date().toISOString(),
  };
  store?.db.close();
  return snap;
}
