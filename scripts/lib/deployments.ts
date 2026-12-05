import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Public testnet identifiers (no secrets). Committed so anyone can inspect the demo on HashScan. */
export interface Deployments {
  network: "hedera-testnet";
  owner?: string;
  agent?: string;
  vendor?: string;
  vault?: string;
  vaultDeployTx?: string;
  auditTopic?: string;
  spike?: { swapTx: string; transferTx: string; at: string };
}

export const DEPLOYMENTS_PATH = "deployments/testnet.json";

export function readDeployments(): Deployments {
  if (!existsSync(DEPLOYMENTS_PATH)) return { network: "hedera-testnet" };
  return JSON.parse(readFileSync(DEPLOYMENTS_PATH, "utf8")) as Deployments;
}

export function writeDeployments(d: Deployments) {
  mkdirSync(dirname(DEPLOYMENTS_PATH), { recursive: true });
  writeFileSync(DEPLOYMENTS_PATH, JSON.stringify(d, null, 2) + "\n");
}

export function writeSecret(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
}
