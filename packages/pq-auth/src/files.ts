import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SignedPolicyUpdate } from "@yourflow/core";
import { ALG } from "./mldsa.ts";
import { PolicyStore } from "./store.ts";

/** Public, committed: the trusted INITIAL owner ML-DSA public key. Rotations live in the log. */
export const TRUST_PATH = "config/trust.json";
/** Accepted, verified updates in order. Re-verified from TRUST_PATH on every load. */
export const POLICY_LOG_PATH = "state/policy-log.json";

export interface TrustFile {
  alg: typeof ALG;
  ownerPqPublicKey: string;
}

export function readTrust(path = TRUST_PATH): TrustFile {
  if (!existsSync(path)) throw new Error(`${path} missing: run \`pnpm owner-cli pq-keygen\` first`);
  const t = JSON.parse(readFileSync(path, "utf8")) as TrustFile;
  if (t.alg !== ALG || !t.ownerPqPublicKey) throw new Error(`${path} is not an ${ALG} trust file`);
  return t;
}

export function loadPolicyStore(vault: string, opts: { trustPath?: string; logPath?: string; now?: () => number } = {}) {
  const trust = readTrust(opts.trustPath);
  const logPath = opts.logPath ?? POLICY_LOG_PATH;
  const log = existsSync(logPath) ? (JSON.parse(readFileSync(logPath, "utf8")).log as unknown[]) : [];
  return PolicyStore.load({ vault, initialSignerPublicKey: trust.ownerPqPublicKey, ...(opts.now ? { now: opts.now } : {}) }, { log });
}

export function savePolicyLog(store: PolicyStore, logPath = POLICY_LOG_PATH) {
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, JSON.stringify(store.toJSON(), null, 2) + "\n");
}

export function readSignedUpdate(path: string): SignedPolicyUpdate {
  return JSON.parse(readFileSync(path, "utf8")) as SignedPolicyUpdate;
}
