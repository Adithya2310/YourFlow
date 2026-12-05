/**
 * Read-only check of everything the swap path depends on, against live testnet state.
 * Exits non-zero if any pinned id, router function, or pool liquidity is wrong.
 */
import { SAUCERSWAP, TOKENS, formatUnits, parseUnits } from "@yourflow/core";
import { HBAR_TO_USDC_PATH, Mirror, V1_ROUTER_ABI, fromLongZero, poolReserves, quoteHbarForExactUsdc, quoteUsdcForExactHbar } from "@yourflow/hedera";
import { decodeFunctionResult, encodeFunctionData, toFunctionSelector } from "viem";

const mirror = new Mirror();
const failures: string[] = [];
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? "✔" : "✘"} ${msg}`);
  if (!ok) failures.push(msg);
};

const usdc = await mirror.token(TOKENS.USDC.id);
check(Number(usdc.decimals) === TOKENS.USDC.decimals && usdc.type === "FUNGIBLE_COMMON",
  `USDC ${TOKENS.USDC.id}: "${usdc.name}" (${usdc.symbol}), ${usdc.decimals} decimals`);
const whbar = await mirror.token(TOKENS.WHBAR.id);
check(Number(whbar.decimals) === TOKENS.WHBAR.decimals, `WHBAR ${TOKENS.WHBAR.id}: "${whbar.name}", ${whbar.decimals} decimals`);

const router = await mirror.contract(SAUCERSWAP.v1Router);
const code = (router.runtime_bytecode ?? "").toLowerCase();
for (const sig of [
  "swapETHForExactTokens(uint256,address[],address,uint256)",
  "getAmountsIn(uint256,address[])",
  "WHBAR()",
]) {
  const sel = toFunctionSelector(`function ${sig}`).slice(2);
  check(code.includes(sel), `router ${SAUCERSWAP.v1Router} exposes ${sig} (0x${sel})`);
}
const whbarAddr = decodeFunctionResult({
  abi: V1_ROUTER_ABI,
  functionName: "WHBAR",
  data: await mirror.call({ to: SAUCERSWAP.v1Router, data: encodeFunctionData({ abi: V1_ROUTER_ABI, functionName: "WHBAR" }) }),
});
check(fromLongZero(whbarAddr) === TOKENS.WHBAR.id || fromLongZero(whbarAddr) === SAUCERSWAP.whbarContract,
  `router.WHBAR() = ${whbarAddr} (${fromLongZero(whbarAddr)})`);
console.log(`  path: ${HBAR_TO_USDC_PATH.join(" -> ")}`);

const pool = await poolReserves(mirror);
const t0 = fromLongZero(pool.token0), t1 = fromLongZero(pool.token1);
const usdcReserve = t0 === TOKENS.USDC.id ? pool.reserve0 : pool.reserve1;
const hbarReserve = t0 === TOKENS.USDC.id ? pool.reserve1 : pool.reserve0;
check(new Set([t0, t1]).has(TOKENS.USDC.id) && new Set([t0, t1]).has(TOKENS.WHBAR.id),
  `pool ${SAUCERSWAP.v1PoolHbarUsdc} pairs ${t0} / ${t1}`);
check(usdcReserve > parseUnits("10000", 6),
  `pool reserves: ${formatUnits(usdcReserve, 6, 2)} USDC / ${formatUnits(hbarReserve, 8, 2)} HBAR`);

const shortfall = parseUnits("80", 6);
const q = await quoteHbarForExactUsdc(mirror, shortfall);
check(q.amountIn > 0n, `quote: exactly 80 USDC costs ${formatUnits(q.amountIn, 8, 4)} HBAR right now`);
const reserveBuy = parseUnits("420", 6);
const q420 = await quoteHbarForExactUsdc(mirror, reserveBuy);
check(q420.amountIn > 0n, `quote: exactly 420 USDC (vault seed) costs ${formatUnits(q420.amountIn, 8, 4)} HBAR`);
const out = await quoteUsdcForExactHbar(mirror, 100_00000000n);
console.log(`  100 HBAR -> ${formatUnits(out, 6, 4)} USDC`);

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nswap path verified");
