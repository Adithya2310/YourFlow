/**
 * Deploys YourFlowVault (no Hedera admin key), associates it with the stablecoin, and funds it
 * with the demo treasury: 420 USDC + 60 HBAR. The vault starts with NO mandate, so every agent
 * action fails closed until the owner activates an ML-DSA-signed policy (`pnpm owner-cli policy-activate`).
 * Usage: pnpm deploy:vault [--redeploy]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { SAUCERSWAP, TOKENS, formatUnits, parseUnits } from "@yourflow/core";
import {
  Mirror,
  VAULT_GAS,
  VaultClient,
  clientFor,
  deployContract,
  hashscan,
  loadOwner,
  loadSecretAccount,
  toLongZero,
  transferToken,
} from "@yourflow/hedera";
import { encodeAbiParameters } from "viem";
import { readDeployments, writeDeployments } from "./lib/deployments.ts";

const VAULT_USDC = parseUnits("420", 6);
const VAULT_HBAR = 60n * 100_000_000n;

const mirror = new Mirror();
const owner = await loadOwner(mirror);
const agent = await loadSecretAccount("agent", mirror);
const client = clientFor(owner);
const d = readDeployments();
const ownerId = owner.accountId.toString();

if (!d.vault || process.argv.includes("--redeploy")) {
  execFileSync("forge", ["build"], { cwd: "contracts", stdio: "inherit" });
  const artifact = JSON.parse(readFileSync("contracts/out/YourFlowVault.sol/YourFlowVault.json", "utf8"));
  const router = await mirror.contract(SAUCERSWAP.v1Router);
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }],
    [toLongZero(TOKENS.USDC.id), toLongZero(TOKENS.WHBAR.id), router.evm_address as `0x${string}`, agent.evmAddress],
  );
  const { contractId, txId } = await deployContract(client, artifact.bytecode.object, args, 4_000_000);
  d.vault = contractId;
  d.vaultDeployTx = txId;
  writeDeployments(d);
  console.log(`✔ deployed vault ${contractId} (no admin key)  ${hashscan.tx(txId)}`);
  await mirror.waitForTransaction(txId);
}

const vault = new VaultClient(d.vault, mirror);
if ((await mirror.tokenBalance(d.vault, TOKENS.USDC.id)) === null) {
  const r = await vault.write(client, "associateStablecoin", [], { gas: VAULT_GAS.associateStablecoin });
  if (!r.ok) throw new Error(`associateStablecoin failed: ${r.status} ${r.error ?? ""}  ${hashscan.tx(r.txId)}`);
  console.log(`✔ vault associated with USDC ${TOKENS.USDC.id}  ${hashscan.tx(r.txId)}`);
  await mirror.waitForTransaction(r.txId);
}

const stable = (await mirror.tokenBalance(d.vault, TOKENS.USDC.id)) ?? 0n;
if (stable < VAULT_USDC) {
  const r = await transferToken(client, TOKENS.USDC.id, ownerId, d.vault, VAULT_USDC - stable);
  if (!r.ok) throw new Error(`USDC funding failed: ${r.status}`);
  console.log(`✔ funded vault with ${formatUnits(VAULT_USDC - stable, 6)} USDC  ${hashscan.tx(r.txId)}`);
  await mirror.waitForTransaction(r.txId);
}

const hbar = await mirror.hbarBalance(d.vault);
if (hbar < VAULT_HBAR) {
  const r = await vault.fundHbar(client, VAULT_HBAR - hbar);
  if (!r.ok) throw new Error(`HBAR funding failed: ${r.status} ${r.error ?? ""}`);
  console.log(`✔ funded vault with ${formatUnits(VAULT_HBAR - hbar, 8)} HBAR  ${hashscan.tx(r.txId)}`);
  await mirror.waitForTransaction(r.txId);
}

const s = await vault.state();
console.log(`\nvault ${d.vault}  ${hashscan.contract(d.vault)}`);
console.log(`  USDC ${formatUnits(s.stable, 6)} | HBAR ${formatUnits(s.hbar, 8, 4)} | reserved ${formatUnits(s.totalReserved, 6)}`);
console.log(`  owner ${s.owner} | agent ${s.agent} (expected ${agent.evmAddress})`);
console.log(`  mandate v${s.policyVersion} ${s.policyVersion === 0n ? "(none: fails closed until the owner activates a signed policy)" : ""}`);
client.close();
