/** Hedera entity ids <-> EVM long-zero addresses, and transaction id normalization. */

export function toLongZero(id: string): `0x${string}` {
  const m = /^0\.0\.(\d+)$/.exec(id);
  if (!m) throw new Error(`not a 0.0.N entity id: ${id}`);
  return `0x${BigInt(m[1]!).toString(16).padStart(40, "0")}`;
}

export function fromLongZero(addr: string): string | null {
  const hex = addr.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(hex) || !hex.startsWith("000000000000000000000000")) return null;
  return `0.0.${BigInt("0x" + hex)}`;
}

/** "0.0.123@1700000000.000000123" -> "0.0.123-1700000000-000000123" (mirror-node / HashScan form). */
export function mirrorTxId(txId: string): string {
  const m = /^(0\.0\.\d+)[@-](\d+)[.-](\d+)$/.exec(txId.trim());
  if (!m) throw new Error(`not a Hedera transaction id: ${txId}`);
  return `${m[1]}-${m[2]}-${m[3]!.padStart(9, "0")}`;
}
