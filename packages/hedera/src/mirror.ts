import { NETWORK } from "@yourflow/core";
import { mirrorTxId, toLongZero } from "./ids.ts";

export interface MirrorTx {
  transaction_id: string;
  result: string;
  name: string;
  consensus_timestamp: string;
  charged_tx_fee: number;
  token_transfers?: { token_id: string; account: string; amount: number }[];
  transfers?: { account: string; amount: number }[];
}

export class MirrorError extends Error {
  constructor(readonly status: number, readonly path: string, message: string) {
    super(`mirror ${status} ${path}: ${message}`);
  }
}

/** Thin client for the public Hedera testnet mirror node (reads, confirmations, free simulations). */
export class Mirror {
  constructor(readonly base: string = NETWORK.mirrorNode) {}

  async get<T>(path: string): Promise<T> {
    const res = await fetch(this.base + path, { signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    if (!res.ok) throw new MirrorError(res.status, path, text.slice(0, 300));
    return JSON.parse(text) as T;
  }

  async account(id: string) {
    return this.get<{
      account: string;
      evm_address: string | null;
      balance: { balance: number; tokens: { token_id: string; balance: number }[] };
      key: { _type: string; key: string } | null;
      max_automatic_token_associations: number;
    }>(`/accounts/${id}?transactions=false`);
  }

  async hbarBalance(id: string): Promise<bigint> {
    return BigInt((await this.account(id)).balance.balance);
  }

  /** Token balance in minor units, or null when the account is not associated with the token. */
  /** New accounts reach the mirror node a few seconds after consensus. */
  async waitForAccount(id: string, timeoutMs = 60_000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await this.account(id);
      } catch (e) {
        if (!(e instanceof MirrorError && e.status === 404) || Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }

  async tokenBalance(accountId: string, tokenId: string): Promise<bigint | null> {
    const r = await this.get<{ tokens: { token_id: string; balance: number }[] }>(
      `/accounts/${accountId}/tokens?token.id=${tokenId}&limit=1`,
    );
    const row = r.tokens.find((t) => t.token_id === tokenId);
    return row ? BigInt(row.balance) : null;
  }

  async token(id: string) {
    return this.get<{ token_id: string; name: string; symbol: string; decimals: string; type: string; total_supply: string }>(
      `/tokens/${id}`,
    );
  }

  /** Every log a contract emitted with `topic0` (an event selector), oldest first, following pagination. */
  async contractLogs(contractId: string, topic0: `0x${string}`): Promise<{ topics: `0x${string}`[]; data: `0x${string}`; transaction_hash: string }[]> {
    type Page = { logs: { topics: `0x${string}`[]; data: `0x${string}`; transaction_hash: string }[]; links: { next: string | null } };
    const out: Page["logs"] = [];
    let path: string | null = `/contracts/${contractId}/results/logs?topic0=${topic0}&order=asc&limit=100`;
    while (path) {
      const page: Page = await this.get<Page>(path);
      out.push(...page.logs);
      path = page.links.next ? page.links.next.replace(/^\/api\/v1/, "") : null;
    }
    return out;
  }

  async contract(id: string) {
    return this.get<{ contract_id: string; evm_address: string; runtime_bytecode: string | null }>(`/contracts/${id}`);
  }

  /** Free read-only EVM call (or simulation) against current state. */
  async call(params: { to: string; data: `0x${string}`; from?: string; value?: bigint; gas?: number }): Promise<`0x${string}`> {
    const res = await fetch(`${this.base}/contracts/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        block: "latest",
        estimate: false,
        to: params.to.startsWith("0x") ? params.to : toLongZero(params.to),
        data: params.data,
        ...(params.from ? { from: params.from.startsWith("0x") ? params.from : toLongZero(params.from) } : {}),
        ...(params.value !== undefined ? { value: Number(params.value) } : {}),
        gas: params.gas ?? 3_000_000,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) throw new MirrorError(res.status, "/contracts/call", text.slice(0, 500));
    return (JSON.parse(text) as { result: `0x${string}` }).result;
  }

  /** Transaction by id; null if the mirror node has not ingested it yet. */
  async transaction(txId: string): Promise<MirrorTx | null> {
    try {
      const r = await this.get<{ transactions: MirrorTx[] }>(`/transactions/${mirrorTxId(txId)}`);
      // The first entry is the parent; child records (e.g. contract-internal transfers) follow.
      return r.transactions[0] ?? null;
    } catch (e) {
      if (e instanceof MirrorError && e.status === 404) return null;
      throw e;
    }
  }

  /** Poll until the mirror node has the transaction (consensus is final once it appears). */
  async waitForTransaction(txId: string, timeoutMs = 60_000): Promise<MirrorTx> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tx = await this.transaction(txId);
      if (tx) return tx;
      await new Promise((r) => setTimeout(r, 2_000));
    }
    throw new Error(`transaction ${txId} not visible on the mirror node after ${timeoutMs} ms`);
  }

  async contractResult(txId: string) {
    return this.get<{ result: string; error_message: string | null; gas_used: number; call_result: string }>(
      `/contracts/results/${mirrorTxId(txId)}`,
    );
  }
}
