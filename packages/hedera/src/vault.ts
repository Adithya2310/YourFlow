import { TOKENS } from "@yourflow/core";
import type { Client } from "@hiero-ledger/sdk";
import {
  type ContractFunctionArgs,
  type ContractFunctionName,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  keccak256,
  encodeAbiParameters,
} from "viem";
import { toLongZero } from "./ids.ts";
import { Mirror, MirrorError } from "./mirror.ts";
import { executeContract, type Submitted } from "./tx.ts";
import { VAULT_ABI } from "./vault-abi.ts";

type ViewName = ContractFunctionName<typeof VAULT_ABI, "view" | "pure">;
type WriteName = ContractFunctionName<typeof VAULT_ABI, "nonpayable" | "payable">;

/** keccak256(abi.encode(vendorId, normalizedInvoiceId)): the on-chain pay-once key. */
export function invoiceKey(vendorId: string, invoiceId: string): `0x${string}` {
  return keccak256(
    encodeAbiParameters([{ type: "string" }, { type: "string" }], [vendorId, normalizeInvoiceId(invoiceId)]),
  );
}

export function normalizeInvoiceId(id: string): string {
  return id.trim().toUpperCase().replace(/\s+/g, "");
}

/** Gas limits measured against testnet (HTS precompile calls are the expensive part). */
export const VAULT_GAS = {
  reserve: 400_000,
  swapHbarForExactStable: 1_500_000,
  buyHbarWithStable: 1_500_000,
  pay: 600_000,
  setMandate: 900_000,
  associateStablecoin: 1_000_000,
  cancelReservation: 200_000,
  withdrawStable: 600_000,
  fund: 100_000,
} as const;

export interface VaultState {
  vault: string;
  stable: bigint;
  hbar: bigint;
  totalReserved: bigint;
  freeStable: bigint;
  shortfall: bigint;
  policyHash: `0x${string}`;
  policyVersion: bigint;
  mandateExpiresAt: bigint;
  maxSwapInTinybar: bigint;
  maxMonthlySellTinybar: bigint;
  soldInWindowTinybar: bigint;
  monthlyCap: bigint;
  paidInWindow: bigint;
  maxBuyStable: bigint;
  agent: `0x${string}`;
  owner: `0x${string}`;
}

export type SimResult = { ok: true } | { ok: false; error: string; args?: readonly unknown[] };

/** The mirror node reports reverts as hex; turn a vault custom error into `Name(arg, ...)`. */
export function decodeVaultError(error: string): string {
  if (!/^0x[0-9a-fA-F]{8,}$/.test(error)) return error;
  try {
    const d = decodeErrorResult({ abi: VAULT_ABI, data: error as `0x${string}` });
    return `${d.errorName}(${(d.args ?? []).map(String).join(", ")})`;
  } catch {
    return error;
  }
}

export class VaultClient {
  constructor(
    readonly vaultId: string,
    readonly mirror = new Mirror(),
  ) {}

  async read<F extends ViewName>(functionName: F, args?: readonly unknown[]) {
    const data = encodeFunctionData({ abi: VAULT_ABI, functionName, args } as never);
    const raw = await this.mirror.call({ to: this.vaultId, data });
    return decodeFunctionResult({ abi: VAULT_ABI, functionName, data: raw } as never) as unknown;
  }

  async state(): Promise<VaultState> {
    const r = (f: ViewName) => this.read(f) as Promise<never>;
    const [acct, stable] = await Promise.all([
      this.mirror.account(this.vaultId),
      this.mirror.tokenBalance(this.vaultId, TOKENS.USDC.id),
    ]);
    const [
      totalReserved,
      freeStable,
      shortfall,
      policyHash,
      policyVersion,
      mandateExpiresAt,
      maxSwapInTinybar,
      maxMonthlySellTinybar,
      soldInWindowTinybar,
      monthlyCap,
      paidInWindow,
      maxBuyStable,
      agent,
      owner,
    ] = await Promise.all([
      r("totalReserved"),
      r("freeStable"),
      r("shortfall"),
      r("policyHash"),
      r("policyVersion"),
      r("mandateExpiresAt"),
      r("maxSwapInTinybar"),
      r("maxMonthlySellTinybar"),
      r("soldInWindowTinybar"),
      r("monthlyCap"),
      r("paidInWindow"),
      r("maxBuyStable"),
      r("agent"),
      r("owner"),
    ]);
    return {
      vault: this.vaultId,
      stable: stable ?? 0n,
      hbar: BigInt(acct.balance.balance),
      totalReserved,
      freeStable,
      shortfall,
      policyHash,
      policyVersion,
      mandateExpiresAt,
      maxSwapInTinybar,
      maxMonthlySellTinybar,
      soldInWindowTinybar,
      monthlyCap,
      paidInWindow,
      maxBuyStable,
      agent,
      owner,
    };
  }

  async reservation(key: `0x${string}`) {
    const [payee, amount, status] = (await this.read("reservations", [key])) as [`0x${string}`, bigint, number];
    return { payee, amount, status: (["None", "Reserved", "Paid", "Cancelled"] as const)[status] ?? "None" };
  }

  /**
   * Free dry-run of a write against current on-chain state, as `from`. Used to show that the
   * vault itself would refuse an action (e.g. a buy that touches reserved funds) without
   * spending a transaction.
   */
  async simulate<F extends WriteName>(
    from: string,
    functionName: F,
    args: ContractFunctionArgs<typeof VAULT_ABI, "nonpayable" | "payable", F>,
  ): Promise<SimResult> {
    const data = encodeFunctionData({ abi: VAULT_ABI, functionName, args } as never);
    try {
      await this.mirror.call({ to: this.vaultId, data, from, gas: 1_500_000 });
      return { ok: true };
    } catch (e) {
      if (!(e instanceof MirrorError)) throw e;
      const revert = /"data"\s*:\s*"(0x[0-9a-fA-F]+)"/.exec(e.message)?.[1];
      if (revert && revert.length >= 10) {
        try {
          const decoded = decodeErrorResult({ abi: VAULT_ABI, data: revert as `0x${string}` });
          return { ok: false, error: decoded.errorName, args: decoded.args };
        } catch {
          return { ok: false, error: `revert ${revert.slice(0, 10)}` };
        }
      }
      return { ok: false, error: e.message };
    }
  }

  write<F extends WriteName>(
    client: Client,
    functionName: F,
    args: ContractFunctionArgs<typeof VAULT_ABI, "nonpayable" | "payable", F>,
    opts: { gas: number; payableTinybar?: bigint; beforeSubmit?: (txId: string) => void | Promise<void> },
  ): Promise<Submitted> {
    const data = encodeFunctionData({ abi: VAULT_ABI, functionName, args } as never);
    return executeContract(client, this.vaultId, data, opts).then((r) => ({ ...r, ...(r.error ? { error: decodeVaultError(r.error) } : {}) }));
  }

  /** Plain HBAR deposit (hits `receive()`). */
  fundHbar(client: Client, tinybar: bigint) {
    return executeContract(client, this.vaultId, "0x", { gas: VAULT_GAS.fund, payableTinybar: tinybar });
  }
}

