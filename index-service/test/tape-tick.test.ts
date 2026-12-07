import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { signerFromKey, verifyAttestation } from '@pulse/index-core/attestation.ts';
import { canonicalJson } from '@pulse/index-core/snapshot.ts';
import { scoreTape, type TapeSourceSample } from '../src/tape/score.ts';
import { buildTick } from '../src/tape/tick.ts';

const SAMPLES: readonly TapeSourceSample[] = [
  {
    source: 'x',
    rawCount: 20,
    effectiveCount: 100,
    authors: 20,
    spanSec: 60,
    capped: true,
    error: null,
    ageSec: 4,
  },
  {
    source: 'bluesky',
    rawCount: 90,
    effectiveCount: 90,
    authors: 70,
    spanSec: 120,
    capped: false,
    error: null,
    ageSec: 7,
  },
  {
    source: 'wikipedia',
    rawCount: 12,
    effectiveCount: 12,
    authors: 5,
    spanSec: 200,
    capped: false,
    error: null,
    ageSec: 2,
  },
];

const CROSS = {
  x: [100, 80, 70, 60, 50, 40, 30],
  bluesky: [90, 70, 60, 50, 40, 30, 20],
  wikipedia: [12, 10, 8, 6, 5, 4, 3],
};

function score() {
  return scoreTape({
    entityId: 'elon-musk',
    samples: SAMPLES,
    crossSection: CROSS,
    previousScore: null,
  });
}

test('a signed tick covers its canonical payload and prices the score at two', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const signer = signerFromKey(privateKey);
  const result = score();
  const signed = buildTick({
    entityId: 'elon-musk',
    label: 'Elon Musk',
    at: new Date('2026-12-06T02:25:00.000Z'),
    score: result,
    signer,
  });

  assert.equal(signed.tick.schema, 'pulse.attention-tick/1');
  assert.equal(signed.tick.indexPrice, Math.round(result.score * 2 * 100) / 100);
  assert.equal(signed.tick.score, result.score);
  assert.equal(signed.tick.policyHash.length, 64);
  assert.ok(signed.attestation);
  assert.equal(signed.attestation.publicKey, signer.publicKey);
  assert.equal(
    verifyAttestation(Buffer.from(canonicalJson(signed.tick), 'utf8'), signed.attestation),
    true,
  );
});

test('an unsigned tick is explicit rather than silently unsigned', () => {
  const signed = buildTick({
    entityId: 'elon-musk',
    label: 'Elon Musk',
    at: new Date('2026-12-06T02:25:00.000Z'),
    score: score(),
    signer: null,
  });
  assert.equal(signed.attestation, null);
  assert.equal(signed.tick.schema, 'pulse.attention-tick/1');
});
