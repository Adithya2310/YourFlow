/**
 * Owner-only tooling. Holds the owner's ML-DSA secret key (~/.yourflow-owner/pq-owner.json) and
 * Hedera key (~/.yourflow-owner/owner.env). The agent process never imports this package.
 *
 *   pnpm owner-cli pq-keygen [--force]
 *   pnpm owner-cli policy-init
 *   pnpm owner-cli policy-sign [--file config/policy.json] [--ttl-hours 168]
 *   pnpm owner-cli policy-activate <state/policy-updates/vN.json>
 *   pnpm owner-cli rotate-signer [--ttl-hours 1]
 *   pnpm owner-cli status
 *   pnpm owner-cli pq-demo         the AGENTS.md authorization cases against the real trust root, in memory only
 *   pnpm owner-cli vault-reset [--usdc 420] [--hbar 60] [--agent-hbar 15]
 *                              demo start state: cancel open reservations, vault USDC exactly --usdc,
 *                              vault HBAR at least --hbar, agent gas at least --agent-hbar
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NETWORK, POLICY_DOMAIN, Policy, SAUCERSWAP, TOKENS, type PolicyPayload, addBps, formatUnits, parseUnits } from "@yourflow/core";
import {
  HBAR_TO_USDC_PATH,
  Mirror,
  OWNER_DIR,
  V1_ROUTER_ABI,
  VAULT_ABI,
  VAULT_GAS,
  VaultClient,
  clientFor,
  executeContract,
  hashscan,
  loadOwner,
  loadSecretAccount,
  quoteHbarForExactUsdc,
  toLongZero,
  transferHbar,
  transferToken,
} from "@yourflow/hedera";
import { encodeEventTopics, encodeFunctionData } from "viem";
import {
  ALG,
  type ApplyResult,
  NoValidPolicy,
  type RejectReason,
  TRUST_PATH,
  b64,
  generateKeypair,
  loadPolicyStore,
  readSignedUpdate,
  savePolicyLog,
  sign,
} from "@yourflow/pq-auth";

const PQ_KEY_PATH = join(OWNER_DIR, "pq-owner.json");
const DEPLOYMENTS = "deployments/testnet.json";
const [cmd = "help", ...rest] = process.argv.slice(2);
const flag = (name: string, fallback?: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : fallback;
};
const now = () => Math.floor(Date.now() / 1000);

function deployments(): { vault?: string; vendor?: string; owner?: string; agent?: string } {
  return existsSync(DEPLOYMENTS) ? JSON.parse(readFileSync(DEPLOYMENTS, "utf8")) : {};
}
function requireVault(): string {
  const v = deployments().vault;
  if (!v) throw new Error("no vault in deployments/testnet.json: run `pnpm deploy:vault` first");
  return v;
}
function readPqKey() {
  if (!existsSync(PQ_KEY_PATH)) throw new Error(`${PQ_KEY_PATH} missing: run \`pnpm owner-cli pq-keygen\``);
  const k = JSON.parse(readFileSync(PQ_KEY_PATH, "utf8"));
  return { publicKey: b64.decode(k.publicKey), secretKey: b64.decode(k.secretKey) };
}
function writePqKey(kp: { publicKey: Uint8Array; secretKey: Uint8Array }) {
  mkdirSync(OWNER_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(
    PQ_KEY_PATH,
    JSON.stringify({ alg: ALG, publicKey: b64.encode(kp.publicKey), secretKey: b64.encode(kp.secretKey) }, null, 2),
    { mode: 0o600 },
  );
  chmodSync(PQ_KEY_PATH, 0o600);
}
function base(action: PolicyPayload["action"], version: number, ttlHours: number) {
  const t = now();
  return {
    domain: POLICY_DOMAIN,
    network: NETWORK.name,
    chainId: NETWORK.chainId,
    vault: requireVault(),
    action,
    version,
    issuedAt: t,
    expiresAt: t + Math.round(ttlHours * 3600),
  } as const;
}

switch (cmd) {
  case "pq-keygen": {
    if (existsSync(PQ_KEY_PATH) && !rest.includes("--force")) {
      throw new Error(`${PQ_KEY_PATH} exists. Use \`pnpm owner-cli rotate-signer\` to change keys (or --force before first use).`);
    }
    const kp = generateKeypair();
    writePqKey(kp);
    mkdirSync("config", { recursive: true });
    writeFileSync(TRUST_PATH, JSON.stringify({ alg: ALG, ownerPqPublicKey: b64.encode(kp.publicKey) }, null, 2) + "\n");
    console.log(`✔ ML-DSA-44 owner key written to ${PQ_KEY_PATH} (0600)`);
    console.log(`✔ trusted public key pinned in ${TRUST_PATH} (commit this file)`);
    break;
  }

  case "policy-init": {
    const d = deployments();
    if (!d.vendor) throw new Error("no vendor in deployments: run `pnpm bootstrap:hedera` first");
    const policy: Policy = {
      payments: {
        asset: "USDC",
        tokenId: "0.0.5449",
        // Monthly caps leave room for ~10 demo runs (500 USDC each) in one 30-day window.
        monthlyCap: "10000000000",
        autoPayLimit: "1000000000",
        vendors: [
          {
            vendorId: "acme-cloud",
            displayName: "Acme Cloud Hosting",
            emailDomains: ["acmecloud.example"],
            payoutAccountId: d.vendor,
            perInvoiceCap: "1000000000",
            perVendorMonthlyCap: "5000000000",
          },
        ],
      },
      trading: {
        allowedSellAssets: ["HBAR"],
        allowedVenues: ["saucerswap-v1"],
        maxSwapInTinybar: "5000000000",
        maxMonthlySellTinybar: "100000000000",
        maxBuyStable: "200000000",
        maxSlippageBps: 100,
        quoteMaxAgeSeconds: 30,
      },
    };
    Policy.parse(policy);
    writeFileSync("config/policy.json", JSON.stringify(policy, null, 2) + "\n");
    console.log("✔ wrote config/policy.json (edit, then `pnpm owner-cli policy-sign`)");
    break;
  }

  case "policy-sign": {
    const vault = requireVault();
    const policy = Policy.parse(JSON.parse(readFileSync(flag("file", "config/policy.json")!, "utf8")));
    const store = loadPolicyStore(vault);
    const version = Number(flag("version", String(store.highestVersion + 1)));
    const payload = { ...base("set_policy", version, Number(flag("ttl-hours", "168"))), policy } as PolicyPayload;
    const signed = sign(payload, readPqKey().secretKey);
    mkdirSync("state/policy-updates", { recursive: true });
    const out = `state/policy-updates/v${version}.json`;
    writeFileSync(out, JSON.stringify(signed, null, 2) + "\n");
    console.log(`✔ signed policy v${version} for vault ${vault} (expires ${new Date(payload.expiresAt * 1000).toISOString()})`);
    console.log(`  ${out}  — activate with: pnpm owner-cli policy-activate ${out}`);
    break;
  }

  case "policy-activate": {
    const file = rest[0];
    if (!file) throw new Error("usage: pnpm owner-cli policy-activate <signed-update.json>");
    const vault = requireVault();
    const store = loadPolicyStore(vault);
    const update = readSignedUpdate(file);
    const r = store.apply(update);
    if (!r.ok) {
      console.error(`✘ rejected: ${r.reason} — ${r.detail}`);
      process.exit(1);
    }
    console.log(`✔ ML-DSA-44 signature verified (noble + OpenSSL): ${r.action} v${r.version}, digest ${r.digest}`);
    if (update.payload.action === "set_policy") {
      const p = update.payload.policy;
      const owner = await loadOwner();
      const client = clientFor(owner);
      const res = await new VaultClient(vault).write(
        client,
        "setMandate",
        [
          r.digest,
          BigInt(update.payload.version),
          BigInt(update.payload.expiresAt),
          p.payments.vendors.map((v) => toLongZero(v.payoutAccountId)),
          p.payments.vendors.map((v) => BigInt(v.perInvoiceCap)),
          p.payments.vendors.map((v) => BigInt(v.perVendorMonthlyCap)),
          {
            monthlyCap: BigInt(p.payments.monthlyCap),
            maxSwapInTinybar: BigInt(p.trading.maxSwapInTinybar),
            maxMonthlySellTinybar: BigInt(p.trading.maxMonthlySellTinybar),
            maxBuyStable: BigInt(p.trading.maxBuyStable),
          },
        ],
        { gas: VAULT_GAS.setMandate },
      );
      client.close();
      if (!res.ok) {
        console.error(`✘ setMandate failed on-chain: ${res.status} ${res.error ?? ""}  ${hashscan.tx(res.txId)}`);
        process.exit(1);
      }
      console.log(`✔ on-chain mandate v${update.payload.version} installed  ${hashscan.tx(res.txId)}`);
    }
    savePolicyLog(store);
    console.log("✔ appended to state/policy-log.json");
    break;
  }

  case "rotate-signer": {
    const store = loadPolicyStore(requireVault());
    const current = readPqKey();
    const next = generateKeypair();
    const payload = {
      ...base("rotate_signer", store.highestVersion + 1, Number(flag("ttl-hours", "1"))),
      newSignerPublicKey: b64.encode(next.publicKey),
    } as PolicyPayload;
    const r = store.apply(sign(payload, current.secretKey));
    if (!r.ok) throw new Error(`rotation rejected: ${r.reason} ${r.detail}`);
    renameSync(PQ_KEY_PATH, `${PQ_KEY_PATH}.v${r.version - 1}.retired`);
    writePqKey(next);
    savePolicyLog(store);
    console.log(`✔ signer rotated at v${r.version}; old key retired, new key in ${PQ_KEY_PATH}`);
    break;
  }

  case "status": {
    const vault = requireVault();
    const store = loadPolicyStore(vault);
    const active = store.active();
    const s = await new VaultClient(vault).state();
    console.log(`off-chain: highest v${store.highestVersion}, active ${active ? `v${active.version} ${active.digest}` : "NONE (fail closed)"}`);
    console.log(`on-chain:  mandate v${s.policyVersion} ${s.policyHash}, expires ${new Date(Number(s.mandateExpiresAt) * 1000).toISOString()}`);
    console.log(`           USDC ${formatUnits(s.stable, 6)}, reserved ${formatUnits(s.totalReserved, 6)}, HBAR ${formatUnits(s.hbar, 8, 4)}`);
    console.log(active && active.digest.toLowerCase() === s.policyHash.toLowerCase() ? "✔ on-chain mandate matches the verified policy" : "✘ on-chain mandate does NOT match the verified policy");
    break;
  }

  case "pq-demo": {
    // Every case runs against the pinned trust root, the verified policy log and the owner's real
    // ML-DSA key, on an in-memory copy of the policy store. Nothing is saved or sent on-chain.
    const vault = requireVault();
    const store = loadPolicyStore(vault);
    const owner = readPqKey();
    const policy = Policy.parse(JSON.parse(readFileSync(flag("file", "config/policy.json")!, "utf8")));
    const v = store.highestVersion;
    const setPolicy = (version: number, p: Policy = policy) => ({ ...base("set_policy", version, 1), policy: p }) as PolicyPayload;
    let failed = 0;
    const show = (name: string, r: ApplyResult, want: "accepted" | RejectReason) => {
      const got = r.ok ? "accepted" : r.reason;
      if (got !== want) failed++;
      console.log(`${got === want ? "✔" : "✘"} ${name.padEnd(58)} ${got}${got === want ? "" : ` (expected ${want})`}`);
    };
    console.log(`trust root ${TRUST_PATH}, vault ${vault}, verified log at v${v}\n`);

    const good = sign(setPolicy(v + 1), owner.secretKey);
    show(`owner signs policy v${v + 1}`, store.apply(good), "accepted");

    const agentKey = generateKeypair(); // any ML-DSA key the agent or relayer could hold
    show(`agent/relayer key signs policy v${v + 2}`, store.apply(sign(setPolicy(v + 2), agentKey.secretKey)), "BAD_SIGNATURE");

    const tampered = structuredClone(sign(setPolicy(v + 2), owner.secretKey));
    if (tampered.payload.action === "set_policy") tampered.payload.policy.payments.vendors[0]!.payoutAccountId = "0.0.4242424";
    show("payout account changed after the owner signed", store.apply(tampered), "BAD_SIGNATURE");

    show(`replay of the accepted v${v + 1}`, store.apply(good), "STALE_OR_REPLAYED");
    show("owner-signed update for a different vault", store.apply(sign({ ...setPolicy(v + 2), vault: "0.0.1" }, owner.secretKey)), "WRONG_VAULT");
    show("owner-signed update that already expired", store.apply(sign({ ...setPolicy(v + 2), issuedAt: now() - 7200, expiresAt: now() - 3600 }, owner.secretKey)), "EXPIRED");

    const next = generateKeypair();
    const rotate = { ...base("rotate_signer", v + 2, 1), newSignerPublicKey: b64.encode(next.publicKey) } as PolicyPayload;
    show(`owner rotates the signer key (v${v + 2})`, store.apply(sign(rotate, owner.secretKey)), "accepted");
    show(`retired owner key signs v${v + 3}`, store.apply(sign(setPolicy(v + 3), owner.secretKey)), "BAD_SIGNATURE");
    show(`new owner key signs v${v + 3}`, store.apply(sign(setPolicy(v + 3), next.secretKey)), "accepted");

    const activeVersion = store.active()?.version;
    if (activeVersion !== v + 3) failed++;
    console.log(`${activeVersion === v + 3 ? "✔" : "✘"} ${"rejected updates leave the last valid policy in force".padEnd(58)} v${activeVersion}`);
    try {
      loadPolicyStore(vault, { logPath: join(OWNER_DIR, "no-such-policy-log.json") }).requireActive();
      failed++;
      console.log("✘ with no valid policy the agent would still act");
    } catch (e) {
      if (!(e instanceof NoValidPolicy)) throw e;
      console.log(`✔ ${"no valid policy: the agent fails closed".padEnd(58)} ${e.message}`);
    }
    console.log(`\nNothing was saved: ${PQ_KEY_PATH} and the policy log are unchanged.`);
    if (failed) process.exitCode = 1;
    break;
  }

  case "vault-reset": {
    // Owner authority only: the agent has no way to cancel reservations or move funds out.
    const vault = requireVault();
    const targetUsdc = parseUnits(flag("usdc", "420")!, 6);
    const minHbar = parseUnits(flag("hbar", "60")!, 8);
    const mirror = new Mirror();
    const owner = await loadOwner(mirror);
    const ownerId = owner.accountId.toString();
    const client = clientFor(owner);
    const vc = new VaultClient(vault, mirror);
    const must = async (label: string, p: Promise<{ ok: boolean; txId: string; status: string; error?: string | null }>) => {
      const r = await p;
      if (!r.ok) throw new Error(`${label} failed: ${r.status} ${r.error ?? ""}  ${hashscan.tx(r.txId)}`);
      await mirror.waitForTransaction(r.txId);
      console.log(`✔ ${label}  ${hashscan.tx(r.txId)}`);
    };

    // 1. Open reservations, found from the vault's own Reserved events (not from the agent's database).
    const [topic0] = encodeEventTopics({ abi: VAULT_ABI, eventName: "Reserved" });
    const keys = [...new Set((await mirror.contractLogs(vault, topic0 as `0x${string}`)).map((l) => l.topics[1] as `0x${string}`))];
    for (const key of keys) {
      if ((await vc.reservation(key)).status !== "Reserved") continue;
      await must(`cancelled open reservation ${key.slice(0, 10)}…`, vc.write(client, "cancelReservation", [key], { gas: VAULT_GAS.cancelReservation }));
    }

    // 2. Stablecoin to exactly the target, buying any missing USDC with an exact-output swap.
    let s = await vc.state();
    if (s.stable > targetUsdc) {
      await must(`withdrew ${formatUnits(s.stable - targetUsdc, 6)} USDC to the owner`, vc.write(client, "withdrawStable", [s.stable - targetUsdc], { gas: VAULT_GAS.withdrawStable }));
    } else if (s.stable < targetUsdc) {
      const need = targetUsdc - s.stable;
      let held = (await mirror.tokenBalance(ownerId, TOKENS.USDC.id)) ?? 0n;
      // The demo vendor is our own test account: bring back what earlier runs paid it, so each
      // run costs ~35 HBAR instead of buying 420 USDC again.
      const vendor = existsSync(".secrets/vendor.env") ? await loadSecretAccount("vendor", mirror) : null;
      const vendorHeld = vendor ? ((await mirror.tokenBalance(vendor.accountId.toString(), TOKENS.USDC.id)) ?? 0n) : 0n;
      if (vendor && held < need && vendorHeld > 0n) {
        const back = vendorHeld < need - held ? vendorHeld : need - held;
        await must(
          `moved ${formatUnits(back, 6)} USDC from the demo vendor ${vendor.accountId} back to the owner`,
          transferToken(client, TOKENS.USDC.id, vendor.accountId.toString(), ownerId, back, { signers: [vendor.key] }),
        );
        held += back;
      }
      if (held < need) {
        const buy = need - held;
        const q = await quoteHbarForExactUsdc(mirror, buy);
        const maxIn = addBps(q.amountIn, 100); // the router refunds whatever it does not use
        const data = encodeFunctionData({
          abi: V1_ROUTER_ABI,
          functionName: "swapETHForExactTokens",
          args: [buy, [...HBAR_TO_USDC_PATH], toLongZero(ownerId), BigInt(now() + 300)],
        });
        await must(
          `owner bought ${formatUnits(buy, 6)} USDC for at most ${formatUnits(maxIn, 8, 4)} HBAR on SaucerSwap`,
          executeContract(client, SAUCERSWAP.v1Router, data, { gas: 1_500_000, payableTinybar: maxIn }),
        );
      }
      await must(`sent ${formatUnits(need, 6)} USDC to the vault`, transferToken(client, TOKENS.USDC.id, ownerId, vault, need));
    }

    // 3. HBAR the agent may sell to cover a shortfall.
    s = await vc.state();
    if (s.hbar < minHbar) await must(`sent ${formatUnits(minHbar - s.hbar, 8, 4)} HBAR to the vault`, vc.fundHbar(client, minHbar - s.hbar));

    // 4. Gas for the agent (it pays for reserve, swap, pay and audit messages).
    const agentId = deployments().agent;
    const minAgent = parseUnits(flag("agent-hbar", "15")!, 8);
    if (agentId) {
      const agentHbar = await mirror.hbarBalance(agentId);
      if (agentHbar < minAgent) await must(`sent ${formatUnits(minAgent - agentHbar, 8, 4)} HBAR to the agent ${agentId} for gas`, transferHbar(client, ownerId, agentId, minAgent - agentHbar));
    }

    s = await vc.state();
    console.log(`vault ${vault}: USDC ${formatUnits(s.stable, 6)}, reserved ${formatUnits(s.totalReserved, 6)}, HBAR ${formatUnits(s.hbar, 8, 4)}`);
    if (agentId) console.log(`agent ${agentId}: ${formatUnits(await mirror.hbarBalance(agentId), 8, 4)} HBAR`);
    client.close();
    break;
  }

  default:
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
}
