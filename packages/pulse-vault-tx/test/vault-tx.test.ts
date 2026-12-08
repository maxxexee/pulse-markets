import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import {
  decodeMargin,
  decodePositionLock,
  depositIx,
  lockIx,
  marginAddress,
  positionAddress,
  settleIx,
  VAULT_PROGRAM_ID,
  vaultConfigAddress,
  vaultTokenAddress,
} from '../src/index.ts';

const OWNER = new PublicKey('11111111111111111111111111111112');
const DESK = new PublicKey('11111111111111111111111111111113');
const MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');

function account(discriminator: readonly number[], body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(discriminator), body]);
}

test('margin account layout decodes the fields the service reads', () => {
  const body = Buffer.alloc(49);
  OWNER.toBuffer().copy(body, 0);
  body.writeBigUInt64LE(1_250_000n, 32);
  body.writeBigUInt64LE(250_000n, 40);
  body[48] = 254;
  const decoded = decodeMargin(
    account([0x85, 0xdc, 0xad, 0xd5, 0xb3, 0xd3, 0x2b, 0xee], body),
  );
  assert.equal(decoded.owner, OWNER.toBase58());
  assert.equal(decoded.free, 1_250_000n);
  assert.equal(decoded.locked, 250_000n);
  assert.equal(decoded.bump, 254);
});

test('position receipt layout decodes the id and settled flag', () => {
  const body = Buffer.alloc(58);
  OWNER.toBuffer().copy(body, 0);
  body.writeBigUInt64LE(42n, 32);
  body.writeBigUInt64LE(7_000_000n, 40);
  body.writeBigInt64LE(-1_500_000n, 48);
  body[56] = 1;
  body[57] = 253;
  const decoded = decodePositionLock(
    account([0xa3, 0x89, 0xa6, 0x1b, 0x70, 0x0e, 0xac, 0x76], body),
  );
  assert.equal(decoded.owner, OWNER.toBase58());
  assert.equal(decoded.key, 42n);
  assert.equal(decoded.amount, 7_000_000n);
  assert.equal(decoded.pnl, -1_500_000n);
  assert.equal(decoded.settled, true);
  assert.equal(decoded.bump, 253);
});

test('a lock instruction carries the key, amount and account order', () => {
  const ix = lockIx({ authority: DESK, owner: OWNER, key: 9n, amount: 60_000_000n });
  assert.equal(ix.programId.toBase58(), VAULT_PROGRAM_ID);
  assert.equal(ix.data.length, 24);
  assert.deepEqual([...ix.data.subarray(0, 8)], [0x15, 0x13, 0xd0, 0x2b, 0xed, 0x3e, 0xff, 0x57]);
  assert.equal(ix.data.readBigUInt64LE(8), 9n);
  assert.equal(ix.data.readBigUInt64LE(16), 60_000_000n);
  assert.deepEqual(
    ix.keys.map((k) => k.pubkey.toBase58()),
    [
      DESK.toBase58(),
      vaultConfigAddress().toBase58(),
      OWNER.toBase58(),
      marginAddress(OWNER).toBase58(),
      positionAddress(OWNER, 9n).toBase58(),
      '11111111111111111111111111111111',
    ],
  );
  assert.equal(ix.keys[0]?.isSigner, true);
});

test('a negative settle pnl is encoded as a signed i64', () => {
  const ix = settleIx({
    authority: DESK,
    owner: OWNER,
    key: 9n,
    pnl: -1_500_000n,
    mint: MINT,
  });
  assert.equal(ix.data.readBigInt64LE(16), -1_500_000n);
  assert.equal(ix.keys.length, 6);
  assert.equal(ix.keys[5]?.pubkey.toBase58(), vaultTokenAddress(MINT).toBase58());
});

test('a deposit names the owner token account and the vault token account', () => {
  const ix = depositIx({ owner: OWNER, mint: MINT, amount: 5_000_000n });
  assert.equal(ix.data.length, 16);
  assert.equal(ix.data.readBigUInt64LE(8), 5_000_000n);
  assert.equal(ix.keys[4]?.pubkey.toBase58(), vaultTokenAddress(MINT).toBase58());
  assert.equal(ix.keys[5]?.isSigner, false);
});
