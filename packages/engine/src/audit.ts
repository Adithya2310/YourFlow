import type { Client } from "@hiero-ledger/sdk";
import { NETWORK } from "@yourflow/core";
import { submitTopicMessage } from "@yourflow/hedera";

/**
 * Public, append-only decision log on Hedera Consensus Service. Messages carry decision codes,
 * the policy version, the on-chain invoice key, and transaction ids only: no email content,
 * vendor names, or amounts (those stay in the private local store).
 */
export interface AuditSink {
  publish(kind: string, data: Record<string, string | number | boolean | null>): Promise<{ txId: string }>;
}

export class HcsAudit implements AuditSink {
  constructor(
    private readonly client: Client,
    readonly topicId: string,
  ) {}

  async publish(kind: string, data: Record<string, string | number | boolean | null>) {
    const message = JSON.stringify({ app: "YourFlow", v: 1, net: NETWORK.name, kind, ...data, ts: Math.floor(Date.now() / 1000) });
    if (Buffer.byteLength(message) > 1024) throw new Error(`audit message too large (${Buffer.byteLength(message)} bytes)`);
    const r = await submitTopicMessage(this.client, this.topicId, message);
    if (!r.ok) throw new Error(`HCS submit failed: ${r.status}`);
    return { txId: r.txId };
  }
}
