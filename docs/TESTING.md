# Testing YourFlow

This guide takes you from a fresh checkout to the three acceptance criteria in [AGENTS.md](../AGENTS.md), run on Hedera testnet. Allow about an hour the first time; most of it is one-time Google and Hedera setup.

Run `pnpm preflight` whenever you are unsure what to do next. It checks every step without spending anything and prints the command that fixes the first problem.

## What is already checked, and what your run checks first

Already checked without your keys:

- Unit tests (`pnpm test`, 49 tests) and vault tests (`pnpm contracts:test`, 14 tests) pass. So do the typecheck and the dashboard build, from a fresh clone.
- The SaucerSwap testnet pool, token IDs and live quotes (`pnpm verify-pair`).
- The policy signing cases (`pnpm owner-cli pq-demo`) with a real ML-DSA key.
- Every command starts and stops with a clear message when a key is missing.

Your run is the first time these happen for real, so watch them most closely:

1. `pnpm deploy:vault`: the vault associates itself with USDC, then receives USDC and HBAR.
2. The gas limits for vault calls, set in `VAULT_GAS` in `packages/hedera/src/vault.ts`.
3. The Gmail sign-ins and the first poll of the `Bills` label.
4. The live LLM: reading the invoice, flagging the payout-change email, and deciding to swap.
5. The vault's first swap through SaucerSwap and its first payment.

If one of these fails, the message names the step and, for vault calls, the decoded revert, such as `OverSwapCap(…)`. See [Troubleshooting](#troubleshooting).

## What you need

- Node 24, pnpm 10, and Foundry 1.5 (`forge --version`).
- A Hedera testnet account from portal.hedera.com with at least 350 HBAR. Setup uses about 300; each later demo run uses about 40. The portal faucet adds 100 HBAR a day.
- A Google account to use as the test mailbox (a new Gmail address is best), and access to Google Cloud Console.
- One LLM key: `ANTHROPIC_API_KEY` (or `ant auth login`), a free `OPENROUTER_API_KEY`, or a free `GEMINI_API_KEY`.

Never paste private keys into chat, issues or screenshots. Keys go only in `~/.yourflow-owner/owner.env`, `.env` and `.secrets/`, which are all outside git.

## 1. Install

```sh
pnpm install
pnpm contracts:setup && pnpm contracts:build
pnpm test && pnpm contracts:test
cp .env.example .env
```

In `.env`, set `LLM_PROVIDER` (`anthropic`, `openrouter` or `gemini`) and that provider's key. `pnpm preflight --llm` makes one small live call to prove the key works.

## 2. Owner keys

Create `~/.yourflow-owner/owner.env`:

```
OWNER_ACCOUNT_ID=0.0.1234567
OWNER_PRIVATE_KEY=<the account's private key, hex or DER, from the portal>
```

```sh
pnpm owner-cli pq-keygen
```

You should see `✔ ML-DSA-44 owner key written` and `✔ trusted public key pinned in config/trust.json`. If it says the key already exists, check with `pnpm preflight`. On a new machine with an older `config/trust.json`, use `pnpm owner-cli pq-keygen --force`, but only before any policy is signed.

## 3. Hedera

Run these in order. Each prints HashScan links; open one or two to see the transactions.

| Command | Expect |
|---|---|
| `pnpm verify-pair` | Token IDs confirmed and a live quote for 80 USDC (about 30–35 HBAR) |
| `pnpm bootstrap:hedera` | `created agent 0.0.x`, `created vendor 0.0.x`, USDC associations, `created audit topic 0.0.x` |
| `pnpm spike` | `✔ swap SUCCESS: +425 USDC` and `✔ vendor transfer SUCCESS: 1 USDC` |
| `pnpm deploy:vault` | `✔ deployed vault`, `✔ vault associated with USDC`, funded with 420 USDC and 60 HBAR. The last lines show `agent 0x… (expected 0x…)`: both addresses must match |
| `pnpm owner-cli policy-init` | `✔ wrote config/policy.json` |
| `pnpm owner-cli policy-sign` | `✔ signed policy v1`, with the path of the signed file |
| `pnpm owner-cli policy-activate state/policy-updates/v1.json` | `✔ ML-DSA-44 signature verified`, `✔ on-chain mandate v1 installed` |
| `pnpm owner-cli status` | `✔ on-chain mandate matches the verified policy` |

The signed policy is valid for 7 days. After that the agent stops (fail closed) until you run `pnpm owner-cli policy-sign` and `policy-activate` with the new version's file.

## 4. Gmail

1. In Google Cloud Console, create a project and enable the Gmail API.
2. On the OAuth consent screen, choose External, leave it in Testing, and add the test mailbox as a test user.
3. Under Credentials, create an OAuth client of type Desktop app. Download its JSON to `.secrets/gmail-oauth-client.json`.
4. Run the commands below. Sign in as the test mailbox both times and leave every requested permission ticked.

```sh
pnpm gmail:auth agent      # read-only; prints the mailbox it reads
pnpm gmail:auth seeder     # insert + labels; pre-fills the same mailbox
pnpm seed setup            # creates the Bills label
pnpm preflight             # the Gmail lines should be green and show the test mailbox
```

Both tokens must belong to the same mailbox: the seeder writes the demo mail and the agent reads it. Tokens in Testing mode expire after 7 days; repeat this step when that happens.

## 5. The demo

Start the dashboard in its own terminal and open http://localhost:3100:

```sh
pnpm web
```

Then:

```sh
pnpm preflight             # all green
pnpm owner-cli vault-reset # 420 USDC in the vault, nothing reserved, agent gas topped up
pnpm demo                  # add --pause to step through each act
```

What you should see, and on the dashboard at the same time:

1. **Invoice arrives.**
   - The terminal shows `discovered and verified: INV-…, 500 USDC`.
   - Then `vault reserved the bill: 420 USDC available is held for it, 80 USDC short`.
   - The dashboard bar shows 420 reserved and 80 short, and the bill's stepper reaches Reserved.
2. **Blocked buy, then swap and payment.**
   - `proposed buy … blocked`, then `the vault refuses it too: vault reverts with ReservedFunds(…)`. Trades shows Blocked.
   - The agent's one-line decision, then `swapped HBAR for exactly 80 USDC` and `paid Acme Cloud Hosting: 500 USDC arrived`.
   - Two HashScan links, for the swap and the payment. Both should show SUCCESS.
3. **Payout change and resend.**
   - The payout-change email goes to owner review, listed under Needs your review.
   - The forwarded copy is marked duplicate, and reopening the original is ignored.
   - `a second payment … would revert in the vault: NotReserved(…)`, and `vendor balance unchanged`.

It ends with `All three acceptance criteria passed on Hedera testnet.` The public audit log on the dashboard (and on HashScan, via the topic link) shows decision codes and transaction ids, with no email text or amounts.

Then run the post-quantum policy checks:

```sh
pnpm owner-cli pq-demo
```

All 11 lines should show ✔. It changes nothing.

## Running it again

```sh
pnpm owner-cli vault-reset && pnpm demo
```

The reset cancels any leftover reservation, moves the USDC paid to the demo vendor back through the owner, tops the vault up to 420 USDC and 60 HBAR, and tops up the agent's gas. Each run uses a new invoice number.

Don't delete `state/`. `state/policy-log.json` holds the verified policy history, so without it the agent fails closed, and the vault only accepts a higher policy version. `state/yourflow.db` holds what the agent has already processed.

To exercise the agent loop instead of the scripted demo:
- Run `pnpm agent run` in one terminal.
- In another, run `pnpm seed invoice 500 2`, then `pnpm seed payout-change`, then `pnpm seed forward`.
- Stop the agent before running `pnpm demo` again.

## Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| `owner key file missing` | No `~/.yourflow-owner/owner.env` | Create it (step 2) |
| `the private key for 0.0.x does not match its on-chain public key` | Wrong key, or a key for another account | Copy the private key for that account from the portal again |
| `INSUFFICIENT_PAYER_BALANCE` | The paying account ran out of HBAR | Use the portal faucet for the owner. For the agent, run `pnpm owner-cli vault-reset` |
| `associateStablecoin failed: … HtsFailed(…)` during `deploy:vault` | The vault could not associate itself with USDC (first real run of this path) | Report it with the full output and the HashScan link |
| `… failed: INSUFFICIENT_GAS` or `CONTRACT_REVERT_EXECUTED` with no reason | A gas limit is too low | Raise that call's value in `VAULT_GAS` (`packages/hedera/src/vault.ts`), retry, and report the change |
| `fail closed: no valid owner-signed policy` | The policy expired (7 days) or was never activated | `pnpm owner-cli policy-sign`, then `policy-activate` with the new version's file |
| `on-chain mandate … != verified policy` | Activation failed on-chain, or the policy log changed | `pnpm owner-cli status`, then sign and activate a new version |
| `invalid_grant` from Google | The Gmail token expired (7 days) or was revoked | `pnpm gmail:auth agent` and `pnpm gmail:auth seeder` |
| `Request had insufficient authentication scopes` from Google | A permission was unticked at consent | Repeat that `pnpm gmail:auth …` and leave all permissions ticked |
| `message … did not reach the agent's Gmail view within 120s` | The agent and seeder tokens are for different mailboxes | `pnpm preflight` shows the agent's mailbox; redo `pnpm gmail:auth seeder` as that account |
| `Gmail label "Bills" not found` | The label was never created | `pnpm seed setup` |
| `LLM_PROVIDER=… is not configured` | No key for the chosen provider | Set it in `.env` |
| `expected the invoice to verify, got REVIEW: …` | The LLM flagged the invoice; the reasons follow | Run `pnpm owner-cli vault-reset && pnpm demo` again, or try another provider |
| `the agent chose not to swap now (waiting)` | The LLM decided to wait; the demo never forces it | Run the demo again. It always uses a bill due in 2 days |
| `the vault holds … USDC, the demo starts from 420 USDC` or `has open reservations` | The previous run did not finish | `pnpm owner-cli vault-reset` |
| `bills from an earlier run are still open` | The local database has unfinished bills | `pnpm owner-cli vault-reset`, then `pnpm agent tick`, then `pnpm demo` |
| `pnpm agent run is running` | The agent loop is running in another terminal | Stop it |
| HTTP 429 from OpenRouter | The free model is rate-limited | Wait a minute, or switch `LLM_PROVIDER` |

## Reporting a problem

Send:
- the command you ran and its full output
- `deployments/testnet.json` (public IDs only)
- the output of `pnpm preflight`, `pnpm owner-cli status` and `pnpm agent status`
- any HashScan links printed

Never send `.env`, `.secrets/` or anything from `~/.yourflow-owner/`.
