/**
 * Pinned Hedera testnet identifiers. Verified 2026-12-05 against the mirror node and
 * SaucerSwap's deployment docs. Never resolve tokens by symbol: testnet has 10+ tokens named "USDC".
 */
export const NETWORK = {
  name: "hedera-testnet",
  chainId: 296,
  mirrorNode: "https://testnet.mirrornode.hedera.com/api/v1",
  jsonRpc: "https://testnet.hashio.io/api",
  hashscan: "https://hashscan.io/testnet",
} as const;

export const TOKENS = {
  /** SaucerSwap's liquid testnet USD Coin (6 decimals). Circle's 0.0.429274 has ~no pool liquidity. */
  USDC: { id: "0.0.5449", decimals: 6, symbol: "USDC" },
  WHBAR: { id: "0.0.15058", decimals: 8, symbol: "WHBAR" },
} as const;

export const HBAR_DECIMALS = 8;

export const SAUCERSWAP = {
  venue: "saucerswap-v1",
  v1Router: "0.0.19264",
  v1Factory: "0.0.9959",
  whbarContract: "0.0.15057",
  v1PoolHbarUsdc: "0.0.2661044",
  v2SwapRouter: "0.0.1414040",
  v2QuoterV2: "0.0.1390002",
  testApi: "https://test-api.saucerswap.finance",
} as const;

export const POLICY_DOMAIN = "YourFlow/policy/v1";
