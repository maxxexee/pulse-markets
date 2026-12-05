import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';

import {
  decodeDayRecord,
  decodeRegistry,
  discriminator,
  dayAddress,
  encodeAnchorDay,
  encodeInitialize,
  keypairFromPem,
  type AnchorDayInput,
} from '../src/adapters/registry-codec.ts';

const PROGRAM_ID = new PublicKey('7KFSESroBqWMJrC3rAkCeoGCBwxWWsUSjDtxEywWPHCf');
const PUBLISHER = new PublicKey('BDFyypNLd5eGdxSjtCUGasgjZm1MFU6WBAbpt1c6ncmc');
const DAY = '2026-12-04';
const HASH = '11'.repeat(32);
const PREV = '22'.repeat(32);
const SIGNATURE = Buffer.alloc(64, 7).toString('base64');
const URI = 'https://pulsemarkets.tech/api/trend-epoch/2026-12-04';

function dayRecordAccount(): Buffer {
  const uri = Buffer.from(URI, 'utf8');
  const uriLength = Buffer.alloc(4);
  uriLength.writeUInt32LE(uri.length);
  const slot = Buffer.alloc(8);
  slot.writeBigUInt64LE(42n);
  return Buffer.concat([
    discriminator('account', 'DayRecord'),
    Buffer.from(DAY, 'utf8'),
    Buffer.from(HASH, 'hex'),
    Buffer.from([1]),
    Buffer.from(PREV, 'hex'),
    Buffer.from(SIGNATURE, 'base64'),
    PUBLISHER.toBuffer(),
    uriLength,
    uri,
    slot,
  ]);
}

test('the hand encoding matches the Anchor discriminators in the IDL', () => {
  assert.deepEqual(
    [...discriminator('global', 'anchor_day')],
    [220, 94, 9, 109, 12, 49, 6, 157],
  );
  assert.deepEqual(
    [...discriminator('global', 'initialize')],
    [175, 175, 109, 31, 13, 152, 155, 237],
  );
});

test('the PEM signer is the published Solana address', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keypair = keypairFromPem(pem);
  const der = publicKey.export({ type: 'spki', format: 'der' });
  assert.equal(keypair.publicKey.toBase58(), new PublicKey(der.subarray(-32)).toBase58());
});

test('anchor_day encodes the day, hash, option, signature and URI', () => {
  const input: AnchorDayInput = {
    day: DAY,
    payloadSha256: HASH,
    prevDigest: PREV,
    signature: SIGNATURE,
    uri: URI,
  };
  const encoded = encodeAnchorDay(input);
  assert.equal(encoded.length, 8 + 10 + 32 + 1 + 32 + 64 + 4 + Buffer.byteLength(URI));
  assert.equal(encoded.subarray(8, 18).toString('utf8'), DAY);
  assert.equal(encoded.subarray(18, 50).toString('hex'), HASH);
  assert.equal(encoded[50], 1);
  assert.equal(encoded.subarray(51, 83).toString('hex'), PREV);
  assert.equal(encoded[83 + 64 - 1], 7);
  assert.equal(encoded.subarray(151).toString('utf8'), URI);
});

test('a first day encodes prev as a null option', () => {
  const encoded = encodeAnchorDay({
    day: DAY,
    payloadSha256: HASH,
    prevDigest: null,
    signature: SIGNATURE,
    uri: URI,
  });
  assert.equal(encoded[50], 0);
  assert.equal(encoded.length, 8 + 10 + 32 + 1 + 64 + 4 + Buffer.byteLength(URI));
});

test('registry initialization encodes the publisher', () => {
  const encoded = encodeInitialize(PUBLISHER);
  assert.equal(encoded.length, 40);
  assert.equal(encoded.subarray(8).toString('hex'), PUBLISHER.toBuffer().toString('hex'));
});

test('day records decode back to the stored fields', () => {
  assert.deepEqual(decodeDayRecord(dayRecordAccount()), {
    day: DAY,
    payloadSha256: HASH,
    prevDigest: PREV,
    signature: SIGNATURE,
    signer: PUBLISHER.toBase58(),
    uri: URI,
    slot: 42n,
  });
});

test('the registry decodes its publisher and tip', () => {
  const account = Buffer.concat([
    discriminator('account', 'Registry'),
    PUBLISHER.toBuffer(),
    Buffer.from([1]),
    Buffer.from(DAY, 'utf8'),
    Buffer.from([1]),
    Buffer.from(HASH, 'hex'),
  ]);
  assert.deepEqual(decodeRegistry(account), {
    publisher: PUBLISHER.toBase58(),
    latestDay: DAY,
    latestDigest: HASH,
  });
});

test('an empty registry decodes without a tip', () => {
  const account = Buffer.concat([
    discriminator('account', 'Registry'),
    PUBLISHER.toBuffer(),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
  assert.deepEqual(decodeRegistry(account), {
    publisher: PUBLISHER.toBase58(),
    latestDay: null,
    latestDigest: null,
  });
});

test('account decoders tolerate Anchor zero padding and reject non-zero tails', () => {
  const empty = Buffer.concat([
    discriminator('account', 'Registry'),
    PUBLISHER.toBuffer(),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
  assert.deepEqual(decodeRegistry(Buffer.concat([empty, Buffer.alloc(42)])), {
    publisher: PUBLISHER.toBase58(),
    latestDay: null,
    latestDigest: null,
  });
  assert.throws(
    () => decodeRegistry(Buffer.concat([empty, Buffer.from([1])])),
    /non-zero data/,
  );
});

test('malformed days, hashes, signatures and URIs are rejected', () => {
  const base = {
    day: DAY,
    payloadSha256: HASH,
    prevDigest: null,
    signature: SIGNATURE,
    uri: URI,
  };
  assert.throws(() => encodeAnchorDay({ ...base, day: '2026/12/04' }), /YYYY-MM-DD/);
  assert.throws(() => encodeAnchorDay({ ...base, payloadSha256: '11' }), /32 bytes/);
  assert.throws(() => encodeAnchorDay({ ...base, signature: 'short' }), /64 bytes/);
  assert.throws(() => encodeAnchorDay({ ...base, uri: 'x'.repeat(201) }), /maximum is 200/);
});

test('day addresses are derived from the day seed', () => {
  assert.notEqual(
    dayAddress(PROGRAM_ID, DAY).toBase58(),
    dayAddress(PROGRAM_ID, '2026-12-05').toBase58(),
  );
});
