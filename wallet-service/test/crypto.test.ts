import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { open, parseKey, seal, WalletKeyError } from '../src/crypto.ts';

const KEY = randomBytes(32);
const SECRET = randomBytes(64);

test('a sealed secret opens for the account it was bound to', () => {
  const sealed = seal(SECRET, KEY, 'user-1');
  assert.deepEqual(Buffer.from(open(sealed, KEY, 'user-1')), SECRET);
});

test('a row moved to another account does not open', () => {
  const sealed = seal(SECRET, KEY, 'user-1');
  assert.throws(() => open(sealed, KEY, 'user-2'), WalletKeyError);
});

test('a changed ciphertext does not open', () => {
  const sealed = seal(SECRET, KEY, 'user-1');
  sealed.ciphertext[0] = (sealed.ciphertext[0] ?? 0) ^ 0xff;
  assert.throws(() => open(sealed, KEY, 'user-1'), WalletKeyError);
});

test('the master key must be 32 bytes of base64', () => {
  assert.throws(() => parseKey(Buffer.from('short').toString('base64')), WalletKeyError);
  assert.equal(parseKey(KEY.toString('base64')).length, 32);
});
