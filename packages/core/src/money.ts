/** Amounts are always bigint minor units in code and decimal strings at the edges. */

export function parseUnits(value: string, decimals: number): bigint {
  const s = value.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount: ${JSON.stringify(value)}`);
  const [whole, frac = ""] = s.split(".") as [string, string?];
  if (frac.length > decimals) {
    if (/[^0]/.test(frac.slice(decimals))) throw new Error(`amount ${value} has more than ${decimals} decimals`);
  }
  const fracPadded = (frac.slice(0, decimals) + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fracPadded || "0");
}

export function formatUnits(value: bigint, decimals: number, maxFraction = decimals): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

export const minBig = (a: bigint, b: bigint) => (a < b ? a : b);
export const maxBig = (a: bigint, b: bigint) => (a > b ? a : b);

/** ceil(a * (10_000 + bps) / 10_000) */
export function addBps(a: bigint, bps: number): bigint {
  const num = a * BigInt(10_000 + bps);
  return (num + 9_999n) / 10_000n;
}

/** floor(a * (10_000 - bps) / 10_000): a minimum-output bound below a quote. */
export function subBps(a: bigint, bps: number): bigint {
  if (bps < 0 || bps > 10_000) throw new Error(`bps out of range: ${bps}`);
  return (a * BigInt(10_000 - bps)) / 10_000n;
}
