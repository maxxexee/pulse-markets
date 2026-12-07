import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnchorReading } from '../src/tape/anchor.ts';
import { combineTilt, pricedScore, tapeTilt, TAPE_TILT_BAND } from '../src/tape/tilt.ts';

const LEVEL: AnchorReading = {
  day: '2026-12-05',
  score: 81.58,
  ageHours: 38.7,
  stale: false,
  signals: 3,
  source: 'remote',
  signer: 'key',
};

test('a tape score at neutral contributes nothing', () => {
  assert.equal(tapeTilt(50, true), 0);
  assert.equal(tapeTilt(100, true), 1);
  assert.equal(tapeTilt(0, true), -1);
  assert.equal(tapeTilt(92, false), null);
});

test('a source that did not speak is left out rather than counted as neutral', () => {
  assert.equal(combineTilt({ news: null, trends: null, tape: 1 }), 1);
  assert.equal(combineTilt({ news: 1, trends: null, tape: null }), 1);
  assert.equal(combineTilt({ news: null, trends: null, tape: null }), 0);
});

test('news carries half the tilt and search interest carries a fifth', () => {
  assert.equal(combineTilt({ news: 1, trends: 0, tape: 0 }), 0.5);
  assert.equal(combineTilt({ news: 0, trends: 1, tape: 0 }), 0.2);
  assert.equal(combineTilt({ news: 0, trends: 0, tape: 1 }), 0.3);
  // A missing source reweights the rest instead of pulling the mean to zero.
  assert.equal(combineTilt({ news: 1, trends: null, tape: 0 }), 0.63);
  // Every source up fully is still one band.
  assert.equal(combineTilt({ news: 1, trends: 1, tape: 1 }), 1);
});

test('the price sits on the level when every tilt is neutral', () => {
  assert.equal(pricedScore(LEVEL, 0), 81.58);
  assert.equal(TAPE_TILT_BAND, 0.1);
});

test('a full tilt moves the price by exactly one band', () => {
  assert.equal(pricedScore(LEVEL, 1), 89.74);
  assert.equal(pricedScore(LEVEL, -1), 73.42);
});

test('the price stays inside the band for a tilt beyond one', () => {
  assert.equal(pricedScore(LEVEL, 4), 89.74);
  assert.equal(pricedScore(LEVEL, -4), 73.42);
});
