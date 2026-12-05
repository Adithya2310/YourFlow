# YourFlow security model

YourFlow lets an AI agent pay bills from a team's treasury. This document lists each check, where it runs, and what an attacker could still do. It does not claim more than the code does.

## Keys and what each one can do

| Key | Stored | Can do | Cannot do |
|---|---|---|---|
| Owner Hedera key (ECDSA) | `~/.yourflow-owner/owner.env`, outside the repo | Deploy the vault, install a mandate, cancel reservations, withdraw free funds, change the agent, transfer ownership | Nothing is enforced against the owner beyond the vault's code |
| Owner ML-DSA-44 key | `~/.yourflow-owner/pq-owner.json`, mode 0600 | Sign policy versions and signer rotations | Move funds by itself; a signed policy only takes effect when the owner installs its digest in the vault |
| Agent / relayer key (ECDSA) | `.secrets/agent.env` | Call `reserve`, `swapHbarForExactStable`, `buyHbarWithStable` and `pay` inside the installed mandate; post to the audit topic | Withdraw, change payees or limits, change the mandate, rotate keys, or pay anyone the owner did not approve |
| Gmail agent token | `.secrets/gmail-agent-token.json` | Read mail (`gmail.readonly`); the agent refuses to start with any other scope | Send, delete or modify mail |
| Gmail seeder token | `.secrets/gmail-seeder-token.json` | Insert demo mail and create the label (demo scripts only) | It is never loaded by the agent |

The agent process loads `.env`, `.secrets/agent.env`, the read-only Gmail token, public deployment IDs, the pinned owner ML-DSA public key, and the verified policy log. It never imports the owner CLI or reads `~/.yourflow-owner/`.

## Where each check runs

| Check | Off-chain (agent) | On-chain (vault) |
|---|---|---|
| Policy signed by the owner's ML-DSA-44 key | Verified by two implementations (noble and OpenSSL 3.5); both must accept | Not verified; the vault stores the policy digest the owner installed |
| Policy version only increases, not expired, right vault and network | Yes | Version must increase; mandate expiry enforced |
| Agent acts only under the policy the owner signed | Before every action, the vault's digest and version must equal the verified policy, otherwise the agent stops | The owner installs the digest with `setMandate` |
| Payee allowlist | Payout account comes from the policy, never from the email | `reserve` and `pay` revert for any other payee |
| Per-invoice, per-payee monthly and global monthly caps | Yes | Yes |
| Auto-pay threshold (above it the owner must approve) | Yes | No (the per-invoice cap is the on-chain bound) |
| Unknown sender, payout change, conflicting totals, low confidence | Routed to owner review | Not applicable |
| Reserve before trade | Buys are checked against free funds | `buyHbarWithStable` reverts with `ReservedFunds` if it would touch reserved stablecoin |
| Swap size | Smallest exact-output sale for the shortfall, live quote plus policy slippage | Output may not exceed the shortfall; input capped per swap and per 30 days |
| Pay each invoice once | Message id, attachment hash, and vendor + invoice id deduplication | Invoice key (hash of vendor and invoice id) can be paid once; it can never be reserved again |
| Uncertain submissions | Transaction ids are stored before submit and reconciled on the mirror node before any retry | Not applicable |

## Email is untrusted

Invoice emails and PDFs are evidence, not instructions. The extraction prompt treats the message as data. The model's output is a schema-validated proposal that deterministic code checks.
- The vendor is matched by sender domain against the signed policy, not by the name in the email.
- The payout account always comes from the policy. An email that names any other account, or asks to change it, goes to owner review.
- A prompt injection can at worst make the extractor mislabel a message. It cannot add a payee, raise a limit, or change where money goes. Those values come from the policy and the vault.

## The post-quantum claim, scoped

What is implemented:
- Policy changes, signer rotations, approved payees, and spending and trading limits are signed with ML-DSA-44 (FIPS 204) by a key the agent never holds.
- The signed payload binds the domain `YourFlow/policy/v1`, the network and chain id, the vault, the action, the full policy, a monotonic version, and an expiry.
- The agent verifies against a pinned initial public key. It rejects updates that are tampered with, stale, replayed, for the wrong vault, or expired, and keeps the last valid policy until it expires. With no valid policy it does nothing.
- `pnpm owner-cli pq-demo` runs these cases against the real trust root and owner key.

What is not post-quantum:
- ML-DSA verification runs off-chain, in the agent. The vault checks that the installed digest matches but does not verify the ML-DSA signature itself.
- Every Hedera transaction is still signed with ECDSA, both the owner's and the agent's. A quantum attacker who recovered the owner's ECDSA key could install any mandate. One who recovered the agent's key would have the agent's limited powers.
- End-to-end post-quantum custody would need ML-DSA verification inside the vault for every privileged call, or post-quantum account keys at the network layer. Hedera has published a migration plan but does not offer them today.

Next step: verify the owner's ML-DSA-44 signature on-chain in `setMandate`, using an existing EVM ML-DSA verifier, so the vault itself rejects an unsigned mandate. Reported cost is about 1.3M gas per verification, within Hedera's 15M gas limit per transaction. It has not been measured on Hedera yet.

## What a stolen agent key could still do

All of this is bounded by the installed mandate:
- Reserve and pay an approved vendor for a fake invoice, up to the per-invoice cap and the payee and global monthly caps.
- Sell HBAR to cover a shortfall it created, up to the per-swap and monthly sell caps. The swap sets an exact output and a maximum input, but the maximum is the agent's choice within the cap.
- Buy HBAR with free stablecoin, up to the per-buy cap per call. The agent sets the minimum output; the vault does not check it against a price. There is no monthly buy cap yet.
- Publish misleading messages to the audit topic. That topic is a record, not an authority.

It cannot withdraw, pay a new address, change limits, install a policy, or touch reserved funds except to pay the reserved payee.

## Privacy

The public HCS audit topic receives only decision codes, policy versions, invoice key hashes and transaction ids. It never receives email text, sender addresses, invoice numbers or amounts. A unit test checks this.

## Known limits of the hackathon build

- The vault has no Hedera admin key, so its code cannot be changed after deployment, including to fix a bug.
- Owner recovery depends on the owner's Hedera key. `transferOwnership` is two-step, but there is no social or post-quantum recovery path.
- Google OAuth tokens in testing mode expire after 7 days.
- One vendor, one stablecoin (SaucerSwap testnet USDC `0.0.5449`) and one pool (SaucerSwap V1 HBAR/USDC) are supported.
