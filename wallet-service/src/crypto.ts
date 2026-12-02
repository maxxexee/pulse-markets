import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Envelope for one wallet secret at rest.
 *
 * AES-256-GCM authenticates the ciphertext, and the account id is bound in as
 * associated data, so a row copied onto another account fails to open instead
 * of handing that account someone else's key.
 */
export interface SealedSecret {
  readonly ciphertext: Buffer;
  readonly iv: Buffer;
  readonly tag: Buffer;
}

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;

export class WalletKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalletKeyError';
  }
}

/** Reads the 32 byte master key. Anything else is a configuration error. */
export function parseKey(base64: string): Buffer {
  const key = Buffer.from(base64.trim(), 'base64');
  if (key.length !== KEY_BYTES) {
    throw new WalletKeyError(`master key must be ${KEY_BYTES} bytes of base64`);
  }
  return key;
}

export function seal(secret: Uint8Array, masterKey: Buffer, accountId: string): SealedSecret {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, masterKey, iv);
  cipher.setAAD(Buffer.from(accountId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return { ciphertext, iv, tag: cipher.getAuthTag() };
}

export function open(sealed: SealedSecret, masterKey: Buffer, accountId: string): Uint8Array {
  try {
    const decipher = createDecipheriv(ALGORITHM, masterKey, sealed.iv);
    decipher.setAAD(Buffer.from(accountId, 'utf8'));
    decipher.setAuthTag(sealed.tag);
    return new Uint8Array(Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]));
  } catch {
    throw new WalletKeyError('stored key does not open for this account');
  }
}
