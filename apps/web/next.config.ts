import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@yourflow/core", "@yourflow/engine", "@yourflow/hedera", "@yourflow/pq-auth"],
  serverExternalPackages: ["@hiero-ledger/sdk"],
  // Keep screenshots and the demo recording free of the dev overlay badge.
  devIndicators: false,
  // next dev otherwise writes upgrade prompts into apps/web/AGENTS.md on every start.
  experimental: { agentUpgrade: false },
};

export default config;
