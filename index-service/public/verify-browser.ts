/**
 * Browser verification for one signed index snapshot.
 *
 * The canonicalisation and signature rules are the same as
 * packages/index-core/src/snapshot.ts and attestation.ts, with noble primitives
 * in place of node:crypto so the check can run in the page.
 */
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha2.js';
import { decodeBase58 } from '../../packages/index-core/src/base58.ts';

export interface Attestation {
  readonly alg: string;
  readonly publicKey: string;
  /** Base64 signature over the canonical payload bytes. */
  readonly signature: string;
  /** Hex SHA-256 of the canonical payload. */
  readonly payloadSha256: string;
  readonly canonicalization: string;
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly hash: boolean;
  readonly signature: boolean;
  readonly error?: string;
}

/** Sorted keys and no insignificant whitespace, matching the publisher. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        out[key] = canonicalize(entry);
      }
    }
    return out;
  }
  return value;
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

/** Checks the published fingerprint and the Ed25519 signature over the file. */
export function verify(snapshot: unknown, attestation: Attestation): VerifyResult {
  try {
    if (attestation.alg !== 'ed25519') {
      return { ok: false, hash: false, signature: false, error: 'unsupported signature' };
    }
    if (attestation.canonicalization !== 'json-sorted-keys-v1') {
      return { ok: false, hash: false, signature: false, error: 'unknown canonical form' };
    }
    const payload = new TextEncoder().encode(JSON.stringify(canonicalize(snapshot)));
    const hash = toHex(sha256(payload)) === attestation.payloadSha256;
    const publicKey = decodeBase58(attestation.publicKey);
    const signature = fromBase64(attestation.signature);
    if (publicKey.length !== 32 || signature.length !== 64) {
      return { ok: false, hash, signature: false, error: 'wrong key or signature length' };
    }
    const valid = ed25519.verify(signature, payload, publicKey);
    return { ok: hash && valid, hash, signature: valid };
  } catch (error) {
    return {
      ok: false,
      hash: false,
      signature: false,
      error: error instanceof Error ? error.message : 'verification failed',
    };
  }
}
