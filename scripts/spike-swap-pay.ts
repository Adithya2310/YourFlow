/**
 * AGENTS.md gate: prove a real SaucerSwap swap and a real vendor transfer on testnet before
 * building on them. The owner buys exactly SEED USDC with the minimum HBAR (exact-output V1
 * swap, unused HBAR refunded by the router), then sends 1 USDC to the vendor.
 */
import { TOKENS, addBps, formatUnits, parseUnits } from "@yourflow/core";
import {
  HBAR_TO_USDC_PATH,
  Mirror,
  V1_ROUTER_ABI,
  clientFor,
  executeContract,
  hashscan,
  loadOwner,
  quoteHbarForExactUsdc,
  toLongZero,
  transferToken,
} from "@yourflow/hedera";
import { SAUCERSWAP } from "@yourflow/core";
import { encodeFunctionData } from "viem";
import { readDeployments, writeDeployments } from "./lib/deployments.ts";

const SEED = parseUnits(process.argv[2] ?? "425", 6); // 420 for the vault + 5 for spike/demo transfers
const mirror = new Mirror();
const owner = await loadOwner(mirror);
const client = clientFor(owner);
const d = readDeployments();
if (!d.vendor) throw new Error("run `pnpm bootstrap:hedera` first");
const ownerId = owner.accountId.toString();

const usdcBefore = (await mirror.tokenBalance(ownerId, TOKENS.USDC.id)) ?? 0n;
const quote = await quoteHbarForExactUsdc(mirror, SEED);
const maxIn = addBps(quote.amountIn, 100); // 1% slippage buffer; router refunds the unused part
console.log(`quote: ${formatUnits(SEED, 6)} USDC needs ${formatUnits(quote.amountIn, 8, 4)} HBAR (sending max ${formatUnits(maxIn, 8, 4)})`);

const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
const swap = await executeContract(
  client,
  SAUCERSWAP.v1Router,
  encodeFunctionData({
    abi: V1_ROUTER_ABI,
    functionName: "swapETHForExactTokens",
    args: [SEED, [...HBAR_TO_USDC_PATH], toLongZero(ownerId), deadline],
  }),
  { gas: 1_500_000, payableTinybar: maxIn },
);
if (!swap.ok) throw new Error(`swap failed: ${swap.status} ${swap.error ?? ""}  ${hashscan.tx(swap.txId)}`);
const swapTx = await mirror.waitForTransaction(swap.txId);
const usdcAfter = (await mirror.tokenBalance(ownerId, TOKENS.USDC.id)) ?? 0n;
console.log(`✔ swap ${swapTx.result}: +${formatUnits(usdcAfter - usdcBefore, 6)} USDC  ${hashscan.tx(swap.txId)}`);

const transfer = await transferToken(client, TOKENS.USDC.id, ownerId, d.vendor, parseUnits("1", 6));
if (!transfer.ok) throw new Error(`transfer failed: ${transfer.status}`);
const transferTx = await mirror.waitForTransaction(transfer.txId);
console.log(`✔ vendor transfer ${transferTx.result}: 1 USDC -> ${d.vendor}  ${hashscan.tx(transfer.txId)}`);

d.spike = { swapTx: swap.txId, transferTx: transfer.txId, at: new Date().toISOString() };
writeDeployments(d);
client.close();
