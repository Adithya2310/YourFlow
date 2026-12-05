import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AccountId, Client, PrivateKey } from "@hiero-ledger/sdk";
import { Mirror } from "./mirror.ts";

export interface Operator {
  accountId: AccountId;
  key: PrivateKey;
  /** EVM address used by contracts (alias for ECDSA accounts, long-zero otherwise). */
  evmAddress: `0x${string}`;
}

/** Owner keys live outside the repo and outside anything the agent process reads. */
export const OWNER_DIR = process.env.YOURFLOW_OWNER_DIR || join(homedir(), ".yourflow-owner");
export const SECRETS_DIR = ".secrets";

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith("#")) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
  return out;
}

/** Parse a portal / SDK key string. Key type comes from the account's on-chain key. */
async function parseKey(accountId: string, raw: string, mirror: Mirror): Promise<PrivateKey> {
  const s = raw.trim().replace(/^0x/, "");
  if (/^30[0-9a-f]+$/i.test(s) && s.length > 64) return PrivateKey.fromStringDer(s);
  const acct = await mirror.account(accountId);
  const type = acct.key?._type;
  if (type === "ECDSA_SECP256K1") return PrivateKey.fromStringECDSA(s);
  if (type === "ED25519") return PrivateKey.fromStringED25519(s);
  throw new Error(`cannot tell the key type of ${accountId} (on-chain key type ${type ?? "unknown"})`);
}

async function toOperator(accountId: string, rawKey: string, mirror: Mirror): Promise<Operator> {
  const key = await parseKey(accountId, rawKey, mirror);
  const acct = await mirror.account(accountId);
  const onChain = acct.key?.key?.toLowerCase();
  const derived = key.publicKey.toStringRaw().toLowerCase();
  if (onChain && !onChain.endsWith(derived)) {
    throw new Error(`the private key for ${accountId} does not match its on-chain public key`);
  }
  const evm = (acct.evm_address ?? "") as `0x${string}`;
  return { accountId: AccountId.fromString(accountId), key, evmAddress: evm };
}

export async function loadOwner(mirror = new Mirror()): Promise<Operator> {
  const path = join(OWNER_DIR, "owner.env");
  if (!existsSync(path)) {
    throw new Error(`owner key file missing: create ${path} with OWNER_ACCOUNT_ID and OWNER_PRIVATE_KEY`);
  }
  const env = parseEnvFile(path);
  if (!env.OWNER_ACCOUNT_ID || !env.OWNER_PRIVATE_KEY) throw new Error(`${path} needs OWNER_ACCOUNT_ID and OWNER_PRIVATE_KEY`);
  return toOperator(env.OWNER_ACCOUNT_ID, env.OWNER_PRIVATE_KEY, mirror);
}

/** Agent/relayer and demo vendor keys, created by bootstrap-hedera into .secrets/. */
export async function loadSecretAccount(name: "agent" | "vendor", mirror = new Mirror()): Promise<Operator> {
  const path = join(SECRETS_DIR, `${name}.env`);
  if (!existsSync(path)) throw new Error(`${path} missing: run \`pnpm bootstrap:hedera\` first`);
  const env = parseEnvFile(path);
  if (!env.ACCOUNT_ID || !env.PRIVATE_KEY) throw new Error(`${path} needs ACCOUNT_ID and PRIVATE_KEY`);
  return toOperator(env.ACCOUNT_ID, env.PRIVATE_KEY, mirror);
}

export function clientFor(op: Operator): Client {
  return Client.forTestnet().setOperator(op.accountId, op.key);
}
