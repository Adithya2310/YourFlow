import { describe, expect, it } from "vitest";
import { NETWORK, POLICY_DOMAIN, type Policy, type PolicyPayload } from "@yourflow/core";
import { b64, generateKeypair, NoValidPolicy, payloadDigest, PolicyStore, sign } from "../src/index.ts";

const VAULT = "0.0.7000001";
const owner = generateKeypair();
const agent = generateKeypair(); // what a compromised agent/relayer could sign with
const T0 = 1_780_000_000;

const policy = (payoutAccountId = "0.0.6000001"): Policy => ({
  payments: {
    asset: "USDC",
    tokenId: "0.0.5449",
    monthlyCap: "2000000000",
    autoPayLimit: "1000000000",
    vendors: [
      {
        vendorId: "acme-cloud",
        displayName: "Acme Cloud",
        emailDomains: ["acme.example"],
        payoutAccountId,
        perInvoiceCap: "1000000000",
        perVendorMonthlyCap: "1500000000",
      },
    ],
  },
  trading: {
    allowedSellAssets: ["HBAR"],
    allowedVenues: ["saucerswap-v1"],
    maxSwapInTinybar: "10000000000",
    maxMonthlySellTinybar: "50000000000",
    maxBuyStable: "200000000",
    maxSlippageBps: 100,
    quoteMaxAgeSeconds: 30,
  },
});

const setPolicy = (version: number, over: Partial<PolicyPayload> = {}, pol = policy()): PolicyPayload =>
  ({
    domain: POLICY_DOMAIN,
    network: NETWORK.name,
    chainId: NETWORK.chainId,
    vault: VAULT,
    action: "set_policy",
    version,
    issuedAt: T0,
    expiresAt: T0 + 86_400,
    policy: pol,
    ...over,
  }) as PolicyPayload;

function makeStore(now = T0 + 10) {
  let t = now;
  const store = new PolicyStore({ vault: VAULT, initialSignerPublicKey: b64.encode(owner.publicKey), now: () => t });
  return { store, setTime: (x: number) => (t = x) };
}

describe("ML-DSA policy updates", () => {
  it("activates an owner-signed update", () => {
    const { store } = makeStore();
    const r = store.apply(sign(setPolicy(1), owner.secretKey));
    expect(r).toMatchObject({ ok: true, version: 1, action: "set_policy" });
    expect(store.requireActive().policy.payments.vendors[0]!.payoutAccountId).toBe("0.0.6000001");
    expect(store.requireActive().digest).toBe(payloadDigest(setPolicy(1)));
  });

  it("rejects an update signed only by the agent/relayer key", () => {
    const { store } = makeStore();
    expect(store.apply(sign(setPolicy(1), agent.secretKey))).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
    expect(store.active()).toBeNull();
  });

  it("rejects a recipient change made after signing", () => {
    const { store } = makeStore();
    const signed = sign(setPolicy(1), owner.secretKey);
    const tampered = structuredClone(signed);
    if (tampered.payload.action !== "set_policy") throw new Error("unreachable");
    tampered.payload.policy.payments.vendors[0]!.payoutAccountId = "0.0.6666666";
    expect(store.apply(tampered)).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("rejects replayed and stale updates and keeps the last valid policy", () => {
    const { store } = makeStore();
    const v1 = sign(setPolicy(1), owner.secretKey);
    const v2 = sign(setPolicy(2, {}, policy("0.0.6000002")), owner.secretKey);
    expect(store.apply(v1).ok).toBe(true);
    expect(store.apply(v2).ok).toBe(true);
    expect(store.apply(v2)).toMatchObject({ ok: false, reason: "STALE_OR_REPLAYED" });
    expect(store.apply(v1)).toMatchObject({ ok: false, reason: "STALE_OR_REPLAYED" });
    expect(store.requireActive().version).toBe(2);
  });

  it("rejects an update for another vault", () => {
    const { store } = makeStore();
    expect(store.apply(sign(setPolicy(1, { vault: "0.0.7000999" }), owner.secretKey))).toMatchObject({
      ok: false,
      reason: "WRONG_VAULT",
    });
  });

  it("rejects an expired update, keeps the last valid policy until it expires, then fails closed", () => {
    const { store, setTime } = makeStore();
    expect(store.apply(sign(setPolicy(1, { expiresAt: T0 + 1_000 }), owner.secretKey)).ok).toBe(true);
    setTime(T0 + 500);
    expect(store.apply(sign(setPolicy(2, { expiresAt: T0 + 400 }), owner.secretKey))).toMatchObject({
      ok: false,
      reason: "EXPIRED",
    });
    expect(store.requireActive().version).toBe(1);
    setTime(T0 + 1_000);
    expect(() => store.requireActive()).toThrow(NoValidPolicy);
  });

  it("fails closed when no policy was ever activated", () => {
    const { store } = makeStore();
    expect(() => store.requireActive()).toThrow(/fail closed/);
  });

  it("rejects wrong-domain payloads even with a valid signature", () => {
    const { store } = makeStore();
    const bad = sign({ ...setPolicy(1), domain: "Other/policy/v1" } as unknown as PolicyPayload, owner.secretKey);
    expect(store.apply(bad)).toMatchObject({ ok: false, reason: "WRONG_DOMAIN" });
  });

  it("rotates the signer: the old key stops working, the new one works", () => {
    const { store } = makeStore();
    const next = generateKeypair();
    const rotate: PolicyPayload = {
      domain: POLICY_DOMAIN,
      network: NETWORK.name,
      chainId: NETWORK.chainId,
      vault: VAULT,
      action: "rotate_signer",
      version: 1,
      issuedAt: T0,
      expiresAt: T0 + 3_600,
      newSignerPublicKey: b64.encode(next.publicKey),
    };
    // A rotation signed by the agent is rejected.
    expect(store.apply(sign(rotate, agent.secretKey))).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
    expect(store.apply(sign(rotate, owner.secretKey)).ok).toBe(true);
    expect(store.apply(sign(setPolicy(2), owner.secretKey))).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
    expect(store.apply(sign(setPolicy(2), next.secretKey)).ok).toBe(true);
    expect(store.signerPublicKey).toBe(b64.encode(next.publicKey));
  });

  it("reloads from its log, re-verifying every entry, and rejects a tampered log", () => {
    const { store } = makeStore();
    store.apply(sign(setPolicy(1), owner.secretKey));
    store.apply(sign(setPolicy(2, {}, policy("0.0.6000002")), owner.secretKey));
    const persisted = JSON.parse(JSON.stringify(store.toJSON()));
    const opts = { vault: VAULT, initialSignerPublicKey: b64.encode(owner.publicKey), now: () => T0 + 20 };
    const reloaded = PolicyStore.load(opts, persisted);
    expect(reloaded.requireActive().version).toBe(2);
    expect(reloaded.highestVersion).toBe(2);

    persisted.log[1].payload.policy.payments.vendors[0].payoutAccountId = "0.0.6666666";
    expect(() => PolicyStore.load(opts, persisted)).toThrow(/entry 1 failed verification: BAD_SIGNATURE/);
  });
});
