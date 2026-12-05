import {
  type Policy,
  type PolicyPayload,
  POLICY_DOMAIN,
  NETWORK,
  SignedPolicyUpdate,
} from "@yourflow/core";
import { b64, payloadDigest, PUBLIC_KEY_BYTES, verify } from "./mldsa.ts";

export type RejectReason =
  | "MALFORMED"
  | "WRONG_DOMAIN"
  | "WRONG_VAULT"
  | "BAD_SIGNATURE"
  | "STALE_OR_REPLAYED"
  | "EXPIRED"
  | "NOT_YET_VALID"
  | "BAD_NEW_SIGNER";

export type ApplyResult =
  | { ok: true; version: number; action: PolicyPayload["action"]; digest: `0x${string}` }
  | { ok: false; reason: RejectReason; detail: string };

export interface ActivePolicy {
  policy: Policy;
  version: number;
  issuedAt: number;
  expiresAt: number;
  digest: `0x${string}`;
}

export class NoValidPolicy extends Error {
  constructor(detail: string) {
    super(`fail closed: no valid owner-signed policy (${detail})`);
  }
}

export interface PolicyStoreOptions {
  /** The vault contract this store governs. Updates for any other vault are rejected. */
  vault: string;
  /** Trusted initial owner ML-DSA-44 public key (base64), pinned in config. */
  initialSignerPublicKey: string;
  /** Unix seconds. Injectable for tests. */
  now?: () => number;
  /** Allowed clock skew for issuedAt in the future, seconds. */
  maxFutureSkewSeconds?: number;
}

/**
 * Activates owner-signed policy updates. Every update is verified against the current signer
 * key; any rejection leaves state untouched, so the last valid policy stays in force until it
 * expires. With no unexpired valid policy, `requireActive()` throws: the agent fails closed.
 *
 * Persistence is the ordered log of accepted updates. Loading replays the whole log through
 * the same verification from the pinned initial key, so a tampered state file is rejected.
 */
export class PolicyStore {
  readonly vault: string;
  readonly #initialSigner: string;
  #now: () => number;
  readonly #skew: number;
  #signer: Uint8Array;
  #highestVersion = 0;
  #active: ActivePolicy | null = null;
  #log: SignedPolicyUpdate[] = [];

  constructor(opts: PolicyStoreOptions) {
    this.vault = opts.vault;
    this.#initialSigner = opts.initialSignerPublicKey;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#skew = opts.maxFutureSkewSeconds ?? 300;
    this.#signer = b64.decode(opts.initialSignerPublicKey);
    if (this.#signer.length !== PUBLIC_KEY_BYTES) throw new Error("initial signer is not an ML-DSA-44 public key");
  }

  apply(input: unknown): ApplyResult {
    const parsed = SignedPolicyUpdate.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.join(".") ?? "";
      if (path.endsWith("domain") || path.endsWith("network") || path.endsWith("chainId")) {
        return { ok: false, reason: "WRONG_DOMAIN", detail: `${path}: ${issue?.message}` };
      }
      return { ok: false, reason: "MALFORMED", detail: `${path}: ${issue?.message}` };
    }
    const update = parsed.data;
    const p = update.payload;

    // Signature first: nothing about an unauthenticated update should influence state or responses.
    if (!verify(p, update.signature, this.#signer)) {
      return { ok: false, reason: "BAD_SIGNATURE", detail: "not signed by the current owner key, or modified after signing" };
    }
    if (p.domain !== POLICY_DOMAIN || p.network !== NETWORK.name || p.chainId !== NETWORK.chainId) {
      return { ok: false, reason: "WRONG_DOMAIN", detail: `${p.domain} ${p.network} ${p.chainId}` };
    }
    if (p.vault !== this.vault) {
      return { ok: false, reason: "WRONG_VAULT", detail: `update is for ${p.vault}, this vault is ${this.vault}` };
    }
    if (p.version <= this.#highestVersion) {
      return { ok: false, reason: "STALE_OR_REPLAYED", detail: `version ${p.version} <= current ${this.#highestVersion}` };
    }
    const now = this.#now();
    if (p.expiresAt <= now) return { ok: false, reason: "EXPIRED", detail: `expired at ${p.expiresAt}, now ${now}` };
    if (p.issuedAt > now + this.#skew || p.issuedAt >= p.expiresAt) {
      return { ok: false, reason: "NOT_YET_VALID", detail: `issuedAt ${p.issuedAt}, now ${now}` };
    }

    const digest = payloadDigest(p);
    if (p.action === "rotate_signer") {
      let next: Uint8Array;
      try {
        next = b64.decode(p.newSignerPublicKey);
      } catch {
        next = new Uint8Array();
      }
      if (next.length !== PUBLIC_KEY_BYTES) {
        return { ok: false, reason: "BAD_NEW_SIGNER", detail: "new signer is not an ML-DSA-44 public key" };
      }
      this.#signer = next;
    } else {
      this.#active = { policy: p.policy, version: p.version, issuedAt: p.issuedAt, expiresAt: p.expiresAt, digest };
    }
    this.#highestVersion = p.version;
    this.#log.push(update);
    return { ok: true, version: p.version, action: p.action, digest };
  }

  /** The policy in force right now, or null (expired or never set). */
  active(): ActivePolicy | null {
    if (!this.#active) return null;
    return this.#active.expiresAt > this.#now() ? this.#active : null;
  }

  requireActive(): ActivePolicy {
    const a = this.active();
    if (a) return a;
    throw new NoValidPolicy(this.#active ? `policy v${this.#active.version} expired at ${this.#active.expiresAt}` : "none activated");
  }

  get signerPublicKey(): string {
    return b64.encode(this.#signer);
  }

  get highestVersion(): number {
    return this.#highestVersion;
  }

  /** The accepted-update log, for persistence. */
  toJSON(): { vault: string; initialSignerPublicKey: string; log: SignedPolicyUpdate[] } {
    return { vault: this.vault, initialSignerPublicKey: this.#initialSigner, log: [...this.#log] };
  }

  /**
   * Rebuild from a persisted log. The pinned initial key comes from config, never from the
   * file. Each entry is re-verified with the clock set to its own issuedAt (so entries that
   * have since expired still prove the version/signer chain); then the real clock applies.
   */
  static load(opts: PolicyStoreOptions, persisted: { log: unknown[] }): PolicyStore {
    let replayNow = 0;
    const store = new PolicyStore({ ...opts, now: () => replayNow });
    for (const [i, entry] of persisted.log.entries()) {
      replayNow = SignedPolicyUpdate.safeParse(entry).data?.payload.issuedAt ?? 0;
      const r = store.apply(entry);
      if (!r.ok) throw new Error(`persisted policy log entry ${i} failed verification: ${r.reason} (${r.detail})`);
    }
    store.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    return store;
  }
}
