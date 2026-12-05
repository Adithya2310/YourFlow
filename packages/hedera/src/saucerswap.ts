import { SAUCERSWAP, TOKENS } from "@yourflow/core";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import { toLongZero } from "./ids.ts";
import type { Mirror } from "./mirror.ts";

/** SaucerSwap V1 RouterV3 (a Uniswap V2-style router whose wrapped native token is WHBAR). */
export const V1_ROUTER_ABI = parseAbi([
  "function WHBAR() view returns (address)",
  "function getAmountsIn(uint256 amountOut, address[] path) view returns (uint256[] amounts)",
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapETHForExactTokens(uint256 amountOut, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
]);

export const V1_PAIR_ABI = parseAbi([
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

export const HBAR_TO_USDC_PATH = [toLongZero(TOKENS.WHBAR.id), toLongZero(TOKENS.USDC.id)] as const;
export const USDC_TO_HBAR_PATH = [toLongZero(TOKENS.USDC.id), toLongZero(TOKENS.WHBAR.id)] as const;

export interface ExactOutQuote {
  /** USDC minor units requested. */
  amountOut: bigint;
  /** Tinybars the pool needs right now for exactly `amountOut`. */
  amountIn: bigint;
  quotedAt: number;
  venue: typeof SAUCERSWAP.venue;
}

/** Fresh on-chain quote: tinybars needed to receive exactly `usdcOut` (6-dec minor units). */
export async function quoteHbarForExactUsdc(mirror: Mirror, usdcOut: bigint): Promise<ExactOutQuote> {
  const data = encodeFunctionData({
    abi: V1_ROUTER_ABI,
    functionName: "getAmountsIn",
    args: [usdcOut, [...HBAR_TO_USDC_PATH]],
  });
  const raw = await mirror.call({ to: SAUCERSWAP.v1Router, data });
  const amounts = decodeFunctionResult({ abi: V1_ROUTER_ABI, functionName: "getAmountsIn", data: raw });
  const amountIn = amounts[0];
  if (amountIn === undefined || amountIn <= 0n) throw new Error("router returned no input amount");
  return { amountOut: usdcOut, amountIn, quotedAt: Date.now(), venue: SAUCERSWAP.venue };
}

/** USDC minor units received for exactly `tinybarIn` (HBAR -> USDC, exact input). */
export async function quoteUsdcOutForHbar(mirror: Mirror, tinybarIn: bigint): Promise<bigint> {
  const data = encodeFunctionData({
    abi: V1_ROUTER_ABI,
    functionName: "getAmountsOut",
    args: [tinybarIn, [...HBAR_TO_USDC_PATH]],
  });
  const raw = await mirror.call({ to: SAUCERSWAP.v1Router, data });
  const amounts = decodeFunctionResult({ abi: V1_ROUTER_ABI, functionName: "getAmountsOut", data: raw });
  const out = amounts[amounts.length - 1];
  if (out === undefined) throw new Error("router returned no output amount");
  return out;
}

/** Tinybars received for exactly `usdcIn` (USDC -> HBAR, exact input): sizes the vault's buy min-out. */
export async function quoteHbarOutForUsdc(mirror: Mirror, usdcIn: bigint): Promise<bigint> {
  const data = encodeFunctionData({
    abi: V1_ROUTER_ABI,
    functionName: "getAmountsOut",
    args: [usdcIn, [...USDC_TO_HBAR_PATH]],
  });
  const raw = await mirror.call({ to: SAUCERSWAP.v1Router, data });
  const amounts = decodeFunctionResult({ abi: V1_ROUTER_ABI, functionName: "getAmountsOut", data: raw });
  const out = amounts[amounts.length - 1];
  if (out === undefined || out <= 0n) throw new Error("router returned no output amount");
  return out;
}

export async function poolReserves(mirror: Mirror, pairId: string = SAUCERSWAP.v1PoolHbarUsdc) {
  const read = (fn: "getReserves" | "token0" | "token1") =>
    mirror.call({ to: pairId, data: encodeFunctionData({ abi: V1_PAIR_ABI, functionName: fn }) });
  const [rRaw, t0Raw, t1Raw] = await Promise.all([read("getReserves"), read("token0"), read("token1")]);
  const [reserve0, reserve1] = decodeFunctionResult({ abi: V1_PAIR_ABI, functionName: "getReserves", data: rRaw });
  const token0 = decodeFunctionResult({ abi: V1_PAIR_ABI, functionName: "token0", data: t0Raw });
  const token1 = decodeFunctionResult({ abi: V1_PAIR_ABI, functionName: "token1", data: t1Raw });
  return { token0, token1, reserve0, reserve1 };
}
