# YourFlow

YourFlow is a treasury agent for small teams. The owner sets spending and trading permissions once. YourFlow discovers bills in Gmail, reserves cash for verified obligations, and can sell an approved holding on Hedera to cover a shortfall. It pays the vendor automatically when the payment falls within the owner's policy.

## Hackathon scope

- Use one input connector: Gmail. Poll a `Bills` label in a dedicated test mailbox and process test invoices. The label limits what the app reads, while Gmail's read-only OAuth scope grants broader mailbox access.
- Use one approved vendor, one stablecoin, and one liquid SaucerSwap pair on Hedera testnet. Verify token IDs, account associations, test balances, and pool liquidity before building around the pair.
- Show a real swap followed by a testnet payment. Target ETHGlobal's Hedera Smartest DeFi Agent track, which requires a real DeFi action on Hedera.
- Keep WhatsApp, other inboxes, broad trading strategies, and additional chains for later. Use a common invoice record so future connectors can feed the same workflow.

## Payment and trading rules

- Keep the monthly payment cap, per-vendor cap, verified payout wallet, and owner approval rules separate from the trading policy. The trading policy sets the maximum exposure, allowed assets and venues, and execution limits.
- Treat email content as untrusted evidence. Extract the vendor, invoice ID, amount, asset, due date, and source message ID. Resolve the payout address from the owner-approved vendor record. Route unknown vendors, address changes, conflicting totals, and ambiguous requests to owner review.
- Reserve available stablecoins for a verified bill before evaluating new trades. Enforce the reserve and payout limits at the wallet or contract that controls the funds. Keep owner approval credentials outside the agent's reach.
- Use a fresh quote to size the smallest permitted sale that can cover the shortfall under the minimum-output and fee constraints. If current prices or policy prevent funding the invoice, wait or request owner approval according to the due date. Pay after confirming the swap and the available balance.
- Deduplicate by vendor and invoice ID. Store swap and payment transaction IDs separately and reconcile uncertain submissions before retrying. Record the policy decision and transaction references. Keep raw email and private invoice details out of public Hedera Consensus Service messages.

## Post-quantum authorization

- For the demo, use an established implementation of NIST ML-DSA (FIPS 204) to sign policy changes with a separate owner-controlled key. Verify the signature before activating the policy. Cover approved payees, spending and trading limits, and signer changes. Keep the signing key outside the agent, its mailbox, and the transaction relayer.
- Sign a canonical payload that binds each change to YourFlow, the chain, the vault, the action, the full policy contents, a monotonically increasing policy version, and an expiry. Use a trusted initial owner public key. Reject tampered, stale, replayed, or wrong-vault updates and keep using the last valid policy until it expires. Fail closed if no valid policy is available.
- Demonstrate that a signed policy update succeeds, while an update signed only by the agent or relayer and a change to the recipient after signing both fail. Test replay and key rotation as well.
- For wallet-level protection, make post-quantum verification mandatory at the custody boundary. An agent or relayer key may submit transactions, but possession of that key alone must grant no independent spending or administrative authority. Enforce a narrowly scoped, owner-signed mandate with on-chain spend accounting and replay protection, or require post-quantum authorization per transaction. Apply the same protection to withdrawals, allowances, key rotation, recovery, and upgrades. Measure verification cost and transaction size on the target network before committing to a verifier.
- Scope the hackathon claim to what is implemented. Off-chain ML-DSA verification protects policy updates in the app. A testnet wallet using native Hedera keys still relies on ECDSA or Ed25519. End-to-end post-quantum protection requires a compatible custody and settlement path, including the network's signing layer. Document which checks run off-chain and which are enforced on-chain.

## Demo acceptance criteria

1. A 500 USDC test invoice arrives in Gmail. YourFlow discovers it automatically, reserves the available 420 USDC, and displays an 80 USDC shortfall.
2. The reservation blocks a proposed buy that would consume those funds. YourFlow uses a live quote to execute a permitted testnet swap, pays the approved vendor, and shows both explorer links. Use equivalent demo amounts if the verified testnet pair needs a different stablecoin.
3. A follow-up asks to change the payout wallet. YourFlow routes it to review. Reopening or forwarding the original invoice produces no second payment.

Start by proving the testnet swap and vendor transfer with test funds. Then wire Gmail intake to the policy checks and the transaction flow.

## References

- [ETHGlobal Hedera prize criteria](https://ethglobal.com/events/agenticmarkets/prizes#hedera)
- [Gmail message filtering](https://developers.google.com/workspace/gmail/api/guides/filtering) and [OAuth scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- [Hedera Agent Kit SaucerSwap plugin](https://github.com/hedera-dev/hak-saucerswap-plugin)
- [NIST ML-DSA standard](https://csrc.nist.gov/pubs/fips/204/final) and [Hedera's post-quantum migration plan](https://hedera.com/blog/post-quantum-cryptography-and-blockchain/)
