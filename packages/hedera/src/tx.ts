import {
  AccountCreateTransaction,
  AccountId,
  type Client,
  ContractCreateFlow,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  HbarUnit,
  PrivateKey,
  Status,
  TokenAssociateTransaction,
  TokenId,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
  type Transaction,
  type TransactionReceipt,
  TransferTransaction,
} from "@hiero-ledger/sdk";
import { Mirror } from "./mirror.ts";

export interface Submitted {
  /** Hedera transaction id, known BEFORE submission so callers can persist it first. */
  txId: string;
  status: string;
  ok: boolean;
  /** For contract calls that reverted: the mirror node's decoded error message. */
  error?: string;
  /** Present when the receipt was obtained (success or a definitive failure status). */
  receipt?: TransactionReceipt;
}

/**
 * Freeze, report the transaction id to `beforeSubmit` (persist it!), execute, and wait for the
 * receipt. Never throws on a failed receipt: returns ok=false with the status instead, so the
 * caller can record it. Network errors after submission do throw; reconcile by txId.
 */
export async function submit(
  client: Client,
  tx: Transaction,
  opts: { beforeSubmit?: (txId: string) => void | Promise<void>; signers?: PrivateKey[] } = {},
): Promise<Submitted> {
  tx.freezeWith(client);
  for (const k of opts.signers ?? []) await tx.sign(k);
  const txId = tx.transactionId!.toString();
  await opts.beforeSubmit?.(txId);
  const response = await tx.execute(client);
  try {
    const receipt = await response.getReceipt(client);
    return { txId, status: receipt.status.toString(), ok: receipt.status === Status.Success, receipt };
  } catch (err) {
    const status = (err as { status?: Status }).status;
    if (status) {
      const res: Submitted = { txId, status: status.toString(), ok: false };
      if (status === Status.ContractRevertExecuted) res.error = await revertReason(txId);
      return res;
    }
    throw err;
  }
}

async function revertReason(txId: string): Promise<string | undefined> {
  const mirror = new Mirror();
  for (let i = 0; i < 10; i++) {
    try {
      const r = await mirror.contractResult(txId);
      return r.error_message ?? undefined;
    } catch {
      await new Promise((r) => setTimeout(r, 1_500));
    }
  }
  return undefined;
}

export async function createEcdsaAccount(client: Client, initialHbar: number, maxAutoAssociations = 0) {
  const key = PrivateKey.generateECDSA();
  const tx = new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key)
    .setInitialBalance(new Hbar(initialHbar))
    .setMaxAutomaticTokenAssociations(maxAutoAssociations);
  tx.freezeWith(client);
  const response = await tx.execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.accountId) throw new Error(`account create failed: ${receipt.status}`);
  return { accountId: receipt.accountId.toString(), key, txId: response.transactionId.toString() };
}

export function associate(client: Client, accountId: string, tokenIds: string[], accountKey: PrivateKey) {
  const tx = new TokenAssociateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setTokenIds(tokenIds.map((t) => TokenId.fromString(t)));
  return submit(client, tx, { signers: [accountKey] });
}

export function transferToken(
  client: Client,
  tokenId: string,
  from: string,
  to: string,
  amount: bigint,
  opts: Parameters<typeof submit>[2] = {},
) {
  const tx = new TransferTransaction()
    .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(from), -Number(amount))
    .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(to), Number(amount));
  return submit(client, tx, opts);
}

export function transferHbar(client: Client, from: string, to: string, tinybar: bigint) {
  const tx = new TransferTransaction()
    .addHbarTransfer(AccountId.fromString(from), Hbar.fromTinybars(-Number(tinybar)))
    .addHbarTransfer(AccountId.fromString(to), Hbar.fromTinybars(Number(tinybar)));
  return submit(client, tx);
}

/** Calls a contract with viem-encoded calldata (selector included). */
export function executeContract(
  client: Client,
  contractId: string,
  data: `0x${string}`,
  opts: { gas: number; payableTinybar?: bigint } & Parameters<typeof submit>[2],
) {
  const tx = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(contractId))
    .setGas(opts.gas)
    .setFunctionParameters(Buffer.from(data.slice(2), "hex"));
  if (opts.payableTinybar) tx.setPayableAmount(Hbar.fromTinybars(Number(opts.payableTinybar)));
  return submit(client, tx, opts);
}

/**
 * Deploys bytecode with NO admin key: nobody (including the owner) can update or delete the
 * contract through Hedera; only the contract's own code governs the funds.
 */
export async function deployContract(client: Client, bytecodeHex: string, constructorArgs: `0x${string}`, gas: number) {
  const flow = new ContractCreateFlow()
    .setBytecode(bytecodeHex.replace(/^0x/, ""))
    .setConstructorParameters(Buffer.from(constructorArgs.slice(2), "hex"))
    .setGas(gas);
  const response = await flow.execute(client);
  const receipt = await response.getReceipt(client);
  if (!receipt.contractId) throw new Error(`contract create failed: ${receipt.status}`);
  return { contractId: receipt.contractId.toString(), txId: response.transactionId.toString() };
}

/** Audit topic: anyone can read, only `submitKey` holders can write. */
export async function createTopic(client: Client, memo: string, submitKey: PrivateKey) {
  const tx = new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(submitKey.publicKey);
  const r = await submit(client, tx);
  const topicId = r.receipt?.topicId?.toString();
  if (!r.ok || !topicId) throw new Error(`topic create failed: ${r.status}`);
  return { topicId, txId: r.txId };
}

export function submitTopicMessage(client: Client, topicId: string, message: string) {
  return submit(client, new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(message));
}

export { Hbar, HbarUnit };
