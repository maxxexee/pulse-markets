import { createHash, createPrivateKey } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';

const DISCRIMINATOR_LEN = 8;
const DAY_LEN = 10;
const HASH_LEN = 32;
const SIGNATURE_LEN = 64;
const MAX_URI_LEN = 200;

const REGISTRY_SEED = Buffer.from('registry');
const DAY_SEED = Buffer.from('day');

export interface RegistryState {
  readonly publisher: string;
  readonly latestDay: string | null;
  readonly latestDigest: string | null;
}

export interface DayAnchor {
  readonly day: string;
  readonly payloadSha256: string;
  readonly prevDigest: string | null;
  readonly signature: string;
  readonly signer: string;
  readonly uri: string;
  readonly slot: bigint;
}

export interface AnchorDayInput {
  readonly day: string;
  readonly payloadSha256: string;
  readonly prevDigest: string | null;
  readonly signature: string;
  readonly uri: string;
}

/** Anchor derives instruction and account discriminators from these names. */
export function discriminator(prefix: 'global' | 'account', name: string): Buffer {
  return createHash('sha256')
    .update(`${prefix}:${name}`)
    .digest()
    .subarray(0, DISCRIMINATOR_LEN);
}

export function registryAddress(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([REGISTRY_SEED], programId)[0];
}

export function dayAddress(programId: PublicKey, day: string): PublicKey {
  const dayBytes = dayBytesFor(day);
  return PublicKey.findProgramAddressSync([DAY_SEED, dayBytes], programId)[0];
}

export function encodeInitialize(publisher: PublicKey): Buffer {
  return Buffer.concat([discriminator('global', 'initialize'), publisher.toBuffer()]);
}

export function encodeAnchorDay(input: AnchorDayInput): Buffer {
  const day = dayBytesFor(input.day);
  const payload = hexBytes(input.payloadSha256, HASH_LEN);
  const prev =
    input.prevDigest === null
      ? Buffer.from([0])
      : Buffer.concat([Buffer.from([1]), hexBytes(input.prevDigest, HASH_LEN)]);
  const signature = Buffer.from(input.signature, 'base64');
  if (signature.length !== SIGNATURE_LEN) {
    throw new Error(`signature must decode to ${SIGNATURE_LEN} bytes`);
  }
  const uri = Buffer.from(input.uri, 'utf8');
  if (uri.length > MAX_URI_LEN) {
    throw new Error(`uri is ${uri.length} bytes, maximum is ${MAX_URI_LEN}`);
  }
  const uriLength = Buffer.alloc(4);
  uriLength.writeUInt32LE(uri.length);

  return Buffer.concat([
    discriminator('global', 'anchor_day'),
    day,
    payload,
    prev,
    signature,
    uriLength,
    uri,
  ]);
}

export function decodeRegistry(data: Buffer): RegistryState {
  const reader = new Reader(data, 'Registry');
  reader.expectDiscriminator('Registry');
  const publisher = new PublicKey(reader.bytes(32)).toBase58();
  const latestDay = reader.optionBytes(DAY_LEN);
  const latestDigest = reader.optionBytes(HASH_LEN);
  reader.expectZeroPadding();
  return {
    publisher,
    latestDay: latestDay === null ? null : latestDay.toString('utf8'),
    latestDigest: latestDigest === null ? null : latestDigest.toString('hex'),
  };
}

export function decodeDayRecord(data: Buffer): DayAnchor {
  const reader = new Reader(data, 'DayRecord');
  reader.expectDiscriminator('DayRecord');
  const day = reader.bytes(DAY_LEN).toString('utf8');
  const payloadSha256 = reader.bytes(HASH_LEN).toString('hex');
  const prev = reader.optionBytes(HASH_LEN);
  const signature = reader.bytes(SIGNATURE_LEN).toString('base64');
  const signer = new PublicKey(reader.bytes(32)).toBase58();
  const uri = reader.string();
  const slot = reader.u64();
  reader.expectZeroPadding();
  return {
    day,
    payloadSha256,
    prevDigest: prev === null ? null : prev.toString('hex'),
    signature,
    signer,
    uri,
    slot,
  };
}

/** The index signer is a PKCS8 Ed25519 key, so its last 32 bytes are the seed. */
export function keypairFromPem(pem: string): Keypair {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`signing key is ${key.asymmetricKeyType ?? 'unknown'}, expected ed25519`);
  }
  const der = key.export({ type: 'pkcs8', format: 'der' });
  if (der.length < 32) {
    throw new Error('signing key is too short to contain an Ed25519 seed');
  }
  return Keypair.fromSeed(new Uint8Array(der.subarray(der.length - 32)));
}

function dayBytesFor(day: string): Buffer {
  const bytes = Buffer.from(day, 'utf8');
  if (bytes.length !== DAY_LEN || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`day must be YYYY-MM-DD, got ${day}`);
  }
  return bytes;
}

function hexBytes(value: string, length: number): Buffer {
  if (value.length !== length * 2 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error(`expected ${length} bytes of lowercase hex, got ${value.length} chars`);
  }
  return Buffer.from(value, 'hex');
}

class Reader {
  private offset = 0;
  private readonly data: Buffer;
  private readonly account: string;

  constructor(data: Buffer, account: string) {
    this.data = data;
    this.account = account;
  }

  expectDiscriminator(name: string): void {
    const expected = discriminator('account', name);
    if (!this.bytes(DISCRIMINATOR_LEN).equals(expected)) {
      throw new Error(`${this.account} account has the wrong discriminator`);
    }
  }

  bytes(length: number): Buffer {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new Error(`${this.account} account ended early`);
    }
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  optionBytes(length: number): Buffer | null {
    const tag = this.u8();
    if (tag === 0) return null;
    if (tag !== 1) {
      throw new Error(`${this.account} account has an invalid option tag ${tag}`);
    }
    return this.bytes(length);
  }

  string(): string {
    const length = this.u32();
    return this.bytes(length).toString('utf8');
  }

  u8(): number {
    this.need(1);
    const value = this.data.readUInt8(this.offset);
    this.offset += 1;
    return value;
  }

  u32(): number {
    this.need(4);
    const value = this.data.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  u64(): bigint {
    this.need(8);
    const value = this.data.readBigUInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  /**
   * Anchor allocates the maximum space for options and strings. A short value
   * leaves the unused tail as zero bytes, so only non-zero data is an error.
   */
  expectZeroPadding(): void {
    for (let index = this.offset; index < this.data.length; index += 1) {
      if (this.data[index] !== 0) {
        throw new Error(`${this.account} account has non-zero data after its fields`);
      }
    }
  }

  private need(length: number): void {
    if (this.offset + length > this.data.length) {
      throw new Error(`${this.account} account ended early`);
    }
  }
}
