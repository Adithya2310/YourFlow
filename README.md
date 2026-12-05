# YourFlow

YourFlow is a treasury agent for small teams. It finds bills in Gmail, sets aside stablecoin for each verified bill, and sells HBAR on SaucerSwap when the balance falls short. It then pays the vendor on Hedera. Every step stays inside a policy the owner signs with a post-quantum key (ML-DSA-44) and installs in an on-chain vault.

Built for ETHGlobal Agentic Markets, Hedera track "Smartest DeFi Agent". Everything runs on Hedera testnet: real mail, a real LLM, a real swap and a real payment. There are no mocks or fallbacks in the product path.

## What the demo shows

1. A vendor emails a 500 USDC invoice with a PDF to the team's `Bills` label. The agent finds it, reads it with an LLM, and checks it against the signed policy. It then reserves the vault's 420 USDC for it and shows an 80 USDC shortfall.
2. While the bill is open, a proposed trade that would spend reserved USDC is refused, by the agent and by the vault. The agent gets a live SaucerSwap quote and decides when to fund the bill. It sells the smallest amount of HBAR that yields exactly 80 USDC, then pays the approved vendor. HashScan links show both transactions.
3. A follow-up email asks to send payments to a new wallet, and it goes to owner review. A forwarded copy of the invoice, or the original reopened, produces no second payment. The vault would also refuse one.

`pnpm demo` runs all three steps and checks each result on the Hedera mirror node.

## How it works

```
Gmail "Bills" label (read-only token)
  -> extract (LLM, email treated as untrusted data)
  -> validate against the signed policy (vendor by sender domain, payout account from policy only)
  -> dedupe (message id, PDF hash, vendor + invoice id)
  -> reserve in the vault (full amount; shortfall = reserved - held)
  -> fund: live SaucerSwap quote, policy limits, LLM chooses swap now / wait / ask the owner
  -> swap HBAR -> exact USDC shortfall in the vault
  -> pay the reserved payee, once
  -> audit: decision codes and tx ids to a public HCS topic (no email content or amounts)
```

| Package | Role |
|---|---|
| `contracts/` | `YourFlowVault.sol`: custody, mandate, reservations, swap and pay limits (Foundry) |
| `packages/core` | Shared types (connector-neutral invoice record, policy), money helpers, canonical JSON |
| `packages/pq-auth` | ML-DSA-44 signing and verification (noble and OpenSSL must both accept), policy store with version, expiry, replay and rotation rules |
| `packages/hedera` | Hiero SDK transactions, vault client, SaucerSwap quotes, mirror node, HashScan links |
| `packages/llm` | One provider per run: Anthropic (official SDK), OpenRouter free models, or Gemini free tier |
| `packages/intake-gmail` | OAuth, history-based polling of one label, MIME and PDF text |
| `packages/engine` | Extraction, validation, deduplication, treasury decisions, reconciliation, SQLite state |
| `apps/agent` | The long-running agent |
| `apps/owner-cli` | Owner-only: keys, policy signing and activation, vault reset |
| `apps/web` | Local dashboard (read-only) |

## What is enforced where

| Rule | Agent (off-chain) | Vault (on-chain) |
|---|---|---|
| Policy signed by the owner's ML-DSA-44 key | ✔ verified twice | Installed digest must match |
| Approved payee only | ✔ | ✔ |
| Per-invoice and monthly caps | ✔ | ✔ |
| Reserved funds cannot be traded | ✔ | ✔ `ReservedFunds` |
| Swap no larger than the shortfall, capped HBAR in | ✔ | ✔ |
| Each invoice paid once | ✔ | ✔ |
| Unknown sender or payout change goes to review | ✔ | n/a |

ML-DSA verification runs off-chain. Hedera transactions are still signed with ECDSA, so custody is not post-quantum end to end. [docs/SECURITY.md](docs/SECURITY.md) covers the key separation, the exact post-quantum claim, and what a stolen agent key could still do.

## Hedera testnet details

| | ID |
|---|---|
| Stablecoin: SaucerSwap testnet USDC (6 decimals) | `0.0.5449` |
| SaucerSwap V1 RouterV3 | `0.0.19264` |
| WHBAR token / contract | `0.0.15058` / `0.0.15057` |
| HBAR/USDC V1 pool | `0.0.2661044` |

`pnpm verify-pair` checks these IDs, the pool's reserves and a live quote. Circle's testnet USDC (`0.0.429274`) is not used because its SaucerSwap pool holds almost no liquidity. Your vault, accounts and audit topic are written to `deployments/testnet.json` when you deploy.

## Run it

Requirements: Node 24, pnpm 10, Foundry 1.5, a Hedera testnet account with about 300 HBAR (portal.hedera.com), and a Google account for a test mailbox.

At any point, `pnpm preflight` checks every step below without spending anything and names the next command to run. The step-by-step test guide is [docs/TESTING.md](docs/TESTING.md).

### 1. Install

```sh
pnpm install
pnpm contracts:setup && pnpm contracts:build
cp .env.example .env              # choose LLM_PROVIDER and set its key
```

### 2. Owner keys (yours, outside the repo)

Create `~/.yourflow-owner/owner.env` with `OWNER_ACCOUNT_ID=0.0.x` and `OWNER_PRIVATE_KEY=...`, then:

```sh
pnpm owner-cli pq-keygen          # ML-DSA-44 key in ~/.yourflow-owner, public key pinned in config/trust.json
```

On a machine that has no `~/.yourflow-owner/pq-owner.json` yet, this also replaces the committed `config/trust.json` with your key.

### 3. Hedera setup

```sh
pnpm verify-pair                  # read-only: token IDs, pool, live quote
pnpm bootstrap:hedera             # agent + vendor accounts, USDC associations, HCS audit topic
pnpm spike                        # owner buys 425 USDC on SaucerSwap, sends 1 USDC to the vendor
pnpm deploy:vault                 # vault (no admin key), funded with 420 USDC + 60 HBAR
pnpm owner-cli policy-init        # config/policy.json: vendor, payout account, caps, trading limits
pnpm owner-cli policy-sign        # ML-DSA-44 signature -> state/policy-updates/v1.json
pnpm owner-cli policy-activate state/policy-updates/v1.json   # verify, then install the digest in the vault
pnpm owner-cli status
```

### 4. Gmail

1. Create a Google Cloud project with the Gmail API enabled.
2. Set up an OAuth consent screen in testing mode, with the test mailbox added as a test user.
3. Create a Desktop OAuth client and save its JSON as `.secrets/gmail-oauth-client.json`. Then, signed in as the test mailbox both times:

```sh
pnpm gmail:auth agent             # gmail.readonly, used by the agent
pnpm gmail:auth seeder            # gmail.insert + gmail.labels, used only by the demo scripts
pnpm seed setup                   # creates the Bills label
```

Tokens in testing mode expire after 7 days.

### 5. Demo

```sh
pnpm preflight                    # everything green?
pnpm web                          # dashboard at http://localhost:3100
pnpm owner-cli vault-reset        # start state: 420 USDC, no open reservations, agent gas topped up
pnpm demo                         # criteria 1-3, checked on the mirror node (--pause to step through)
pnpm owner-cli pq-demo            # signed update accepted; agent-signed, tampered, replayed, stale rejected; rotation
```

To run the agent on its own instead of the scripted demo:

```sh
pnpm agent run                    # poll Gmail and process bills continuously
pnpm seed invoice 500 2           # 500 USDC due in 2 days
pnpm seed payout-change
pnpm seed forward
pnpm agent propose-buy 100        # a trade proposal, checked against reservations
```

## Tests

```sh
pnpm test                   # policy signatures and rotation, intake, deduplication, review routing, treasury
pnpm contracts:test         # vault: allowlist, caps, monthly windows, pay-once, reserved funds, owner-only admin
pnpm typecheck
```

Unit tests use small test doubles for the chain and the LLM. The acceptance criteria are checked only against testnet, by `pnpm demo`.

## Scope

- One input connector (Gmail), one vendor, one stablecoin, and one pool. Other connectors can produce the same invoice record.
- ML-DSA protects policy changes in the app. Moving the signature check on-chain, so the vault verifies ML-DSA itself, is the next step.
- The LLM extracts invoice data and chooses when to fund. It never sets payees, amounts or limits. Those come from the signed policy and the vault.
