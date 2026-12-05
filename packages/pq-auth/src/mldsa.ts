import { createPublicKey, verify as nodeVerify, type webcrypto } from "node:crypto";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { canonicalBytes, type PolicyPayload, type SignedPolicyUpdate } from "@yourflow/core";

export const ALG = "ML-DSA-44" as const;
export const PUBLIC_KEY_BYTES = 1312;
export const SIGNATURE_BYTES = 2420;

export interface MlDsaKeypair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export const b64 = {
  encode: (u: Uint8Array) => Buffer.from(u).toString("base64"),
  decode: (s: string) => new Uint8Array(Buffer.from(s, "base64")),
};

/** Owner-side only. The agent never holds a secret key. */
export function generateKeypair(seed?: Uint8Array): MlDsaKeypair {
  return ml_dsa44.keygen(seed);
}

/**
 * The exact bytes that get signed: canonical JSON of the payload, whose `domain`, `network`,
 * `chainId`, `vault`, `action`, `version` and `expiresAt` fields bind the signature to one
 * use. Context is empty so the same signature can be verified by an on-chain verifier.
 */
export function signingBytes(payload: PolicyPayload): Uint8Array {
  return canonicalBytes(payload);
}

/** sha256 of the signed bytes: what the vault's on-chain mandate records as `policyHash`. */
export function payloadDigest(payload: PolicyPayload): `0x${string}` {
  return `0x${bytesToHex(sha256(signingBytes(payload)))}`;
}

export function sign(payload: PolicyPayload, secretKey: Uint8Array): SignedPolicyUpdate {
  const signature = ml_dsa44.sign(signingBytes(payload), secretKey);
  return { alg: ALG, payload, signature: b64.encode(signature) };
}

/**
 * Accepts only if BOTH the pure-JS noble implementation and Node's OpenSSL 3.5 ML-DSA accept.
 * noble is self-audited only; requiring two independent implementations to agree means a bug
 * in either one cannot make a forged policy pass.
 */
export function verify(payload: PolicyPayload, signatureB64: string, publicKey: Uint8Array): boolean {
  let sig: Uint8Array;
  try {
    sig = b64.decode(signatureB64);
  } catch {
    return false;
  }
  if (sig.length !== SIGNATURE_BYTES || publicKey.length !== PUBLIC_KEY_BYTES) return false;
  const msg = signingBytes(payload);
  let nobleOk = false;
  try {
    nobleOk = ml_dsa44.verify(sig, msg, publicKey);
  } catch {
    nobleOk = false;
  }
  if (!nobleOk) return false;
  try {
    const key = createPublicKey({
      // ML-DSA "AKP" JWK (draft-ietf-cose-dilithium); Node's JsonWebKey type predates it.
      key: { kty: "AKP", alg: ALG, pub: Buffer.from(publicKey).toString("base64url") } as webcrypto.JsonWebKey,
      format: "jwk",
    });
    return nodeVerify(null, msg, key, sig);
  } catch {
    return false;
  }
}
