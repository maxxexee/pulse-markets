import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { signPayload, signerFromKey } from '@pulse/index-core/attestation.ts';
import { canonicalJson } from '@pulse/index-core/snapshot.ts';
import { perpConfigFromEnv, verifyTapeTick, type PerpConfig, type TapeTick } from '../src/perp.ts';

const signer = signerFromKey(generateKeyPairSync('ed25519').privateKey);
const CONFIG: PerpConfig = {
  tapePublicKey: signer.publicKey,
  tickMaxAgeSec: 180,
  depth: 2500,
  feeBps: 10,
  maintenanceBps: 500,
  maxLeverage: 5,
  fundingCapPerHour: 0.005,
  demoBalance: 1000,
  maxCollateral: 250,
  maxOpenInterest: 5000,
};

function tick(overrides: Partial<TapeTick> = {}): TapeTick {
  return {
    schema: 'pulse.attention-tick/1',
    entityId: 'elon-musk',
    label: 'Elon Musk',
    at: new Date().toISOString(),
    windowSec: 300,
    indexPrice: 104.64,
    score: 52.32,
    status: 'warming',
    policyHash: 'hash',
    ...overrides,
  };
}

function signed(value: TapeTick, withSigner = signer) {
  return {
    tick: value,
    attestation: signPayload(Buffer.from(canonicalJson(value), 'utf8'), withSigner),
  };
}

test('a fresh tick from the pinned publisher prices a fill', () => {
  const verified = verifyTapeTick(signed(tick()), 'elon-musk', CONFIG);
  assert.equal(verified.indexPrice, 104.64);
});

test('a changed tick no longer matches its signature', () => {
  const tape = signed(tick());
  const tampered = { ...tape, tick: { ...tape.tick, indexPrice: 300 } };
  assert.throws(() => verifyTapeTick(tampered, 'elon-musk', CONFIG), /signature/);
});

test('a tick signed by another publisher is refused', () => {
  const other = signerFromKey(generateKeyPairSync('ed25519').privateKey);
  assert.throws(() => verifyTapeTick(signed(tick(), other), 'elon-musk', CONFIG), /publisher/);
});

test('a stale tick and a future tick are both refused', () => {
  const stale = tick({ at: new Date(Date.now() - 600_000).toISOString() });
  assert.throws(() => verifyTapeTick(signed(stale), 'elon-musk', CONFIG), /stale/);
  const future = tick({ at: new Date(Date.now() + 120_000).toISOString() });
  assert.throws(() => verifyTapeTick(signed(future), 'elon-musk', CONFIG), /future/);
});

test('the tick must be for the entity being traded', () => {
  assert.throws(() => verifyTapeTick(signed(tick()), 'openai', CONFIG), /another entity/);
});

test('a tick priced on a fresh anchor is accepted', () => {
  const anchored = tick({
    indexPrice: 163.16,
    anchor: { day: '2026-12-05', score: 81.58, ageHours: 38.7, stale: false, tilt: 0.4 },
  });
  assert.equal(verifyTapeTick(signed(anchored), 'elon-musk', CONFIG).indexPrice, 163.16);
});

test('a tick priced on an anchor past the policy age is refused', () => {
  const anchored = tick({
    anchor: { day: '2026-12-03', score: 81.58, ageHours: 60, stale: true, tilt: 0 },
  });
  assert.throws(() => verifyTapeTick(signed(anchored), 'elon-musk', CONFIG), /anchor is stale/);
});

test('an anchor score outside 0 to 100 is refused', () => {
  const anchored = tick({ anchor: { day: '2026-12-05', score: 140, ageHours: 10, tilt: 0 } });
  assert.throws(() => verifyTapeTick(signed(anchored), 'elon-musk', CONFIG), /anchor score/);
});

test('perp terms come from env with fixed demo defaults', () => {
  const config = perpConfigFromEnv({ PULSE_PERP_DEPTH: '3000' });
  assert.equal(config.depth, 3000);
  assert.equal(config.maxLeverage, 5);
  assert.equal(config.tapePublicKey.length > 0, true);
});
