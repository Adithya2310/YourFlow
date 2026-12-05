import { NETWORK } from "@yourflow/core";
import { mirrorTxId } from "./ids.ts";

export const hashscan = {
  tx: (txId: string) => `${NETWORK.hashscan}/transaction/${mirrorTxId(txId)}`,
  account: (id: string) => `${NETWORK.hashscan}/account/${id}`,
  contract: (id: string) => `${NETWORK.hashscan}/contract/${id}`,
  token: (id: string) => `${NETWORK.hashscan}/token/${id}`,
  topic: (id: string) => `${NETWORK.hashscan}/topic/${id}`,
};
