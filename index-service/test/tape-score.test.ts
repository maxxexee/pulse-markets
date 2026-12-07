import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreTape, type TapeSource, type TapeSourceSample } from '../src/tape/score.ts';

const CROSS = {
  x: [100, 80, 70, 60, 50, 40, 30],
  bluesky: [90, 70, 60, 50, 40, 30, 20],
  wikipedia: [12, 10, 8, 6, 5, 4, 3],
} as const;

function s(
  source: TapeSource,
  count: number,
  authors = count,
  extra: Partial<TapeSourceSample> = {},
): TapeSourceSample {
  return {
    source,
    rawCount: count,
    effectiveCount: count,
    authors,
    spanSec: 0,
    capped: false,
    error: null,
    ageSec: 0,
    ...extra,
  };
}

function twelve(value: number): number[] {
  return Array.from({ length: 12 }, () => value);
}

test('the busiest entity scores above the basket and the quietest below', () => {
  const high = scoreTape({
    entityId: 'elon-musk',
    samples: [s('x', 100), s('bluesky', 90), s('wikipedia', 12)],
    crossSection: CROSS,
    previousScore: null,
  });
  const low = scoreTape({
    entityId: 'jensen-huang',
    samples: [s('x', 30), s('bluesky', 20), s('wikipedia', 3)],
    crossSection: CROSS,
    previousScore: null,
  });

  assert.equal(high.status, 'warming');
  assert.ok(high.score > 60 && high.score < 90, `high score ${high.score}`);
  assert.ok(low.score < 45, `low score ${low.score}`);
  assert.ok(high.score > low.score + 20);
  assert.deepEqual(
    high.sources.map((source) => source.source),
    ['x', 'bluesky', 'wikipedia'],
  );
  assert.ok(high.sources.every((source) => source.basis === 'cross'));
  assert.ok(high.sources.every((source) => source.historySamples === 0));
});

test('a thin source contributes no weight while the others still score', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [s('x', 5), s('bluesky', 90), s('wikipedia', 12)],
    crossSection: CROSS,
    previousScore: null,
  });
  const x = result.sources.find((source) => source.source === 'x');
  assert.ok(x);
  assert.equal(x.status, 'thin');
  assert.equal(x.appliedWeight, 0);
  assert.ok(result.score > 50, `score ${result.score}`);
  assert.equal(result.status, 'warming');
});

test('when every source is thin the previous score is held, not fabricated', () => {
  const result = scoreTape({
    entityId: 'openai',
    samples: [s('x', 5), s('bluesky', 5), s('wikipedia', 0)],
    crossSection: CROSS,
    previousScore: 62,
  });
  assert.equal(result.status, 'thin');
  assert.equal(result.score, 62);
  assert.equal(result.rawScore, 62);
  assert.equal(result.delta, 0);
  assert.ok(result.sources.every((source) => source.appliedWeight === 0));
});

test('a degraded source is reported and the remaining sources carry the score', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [
      s('x', 0, 0, { error: 'HTTP 429' }),
      s('bluesky', 90),
      s('wikipedia', 12),
    ],
    crossSection: CROSS,
    previousScore: 50,
  });
  const x = result.sources.find((source) => source.source === 'x');
  assert.ok(x);
  assert.equal(x.status, 'degraded');
  assert.equal(x.appliedWeight, 0);
  assert.equal(result.status, 'degraded');
  assert.ok(result.score > 50, `score ${result.score}`);
});

test('when every source is degraded the previous score is held', () => {
  const result = scoreTape({
    entityId: 'openai',
    samples: [
      s('x', 0, 0, { error: 'x down' }),
      s('bluesky', 0, 0, { error: 'bluesky down' }),
      s('wikipedia', 0, 0, { error: 'wiki down' }),
    ],
    crossSection: CROSS,
    previousScore: 55,
  });
  assert.equal(result.status, 'degraded');
  assert.equal(result.score, 55);
  assert.equal(result.rawScore, 55);
});

test('disagreeing sources are pulled toward the middle instead of averaged blind', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [s('x', 100), s('bluesky', 20), s('wikipedia', 6)],
    crossSection: CROSS,
    previousScore: null,
  });
  const usable = result.sources.filter((source) => source.appliedWeight > 0);
  const weight = usable.reduce((total, source) => total + source.appliedWeight, 0);
  const weighted = usable.reduce(
    (total, source) => total + source.score * source.appliedWeight,
    0,
  ) / weight;

  assert.equal(result.status, 'divergent');
  assert.ok(result.divergence > 20, `divergence ${result.divergence}`);
  assert.ok(Math.abs(result.rawScore - 50) < Math.abs(weighted - 50));
});

test('smoothing moves toward the raw score without jumping the tick cap', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [s('x', 70), s('bluesky', 60), s('wikipedia', 8)],
    history: {
      x: twelve(60),
      bluesky: twelve(50),
      wikipedia: twelve(6),
    },
    crossSection: CROSS,
    previousScore: 70,
  });
  assert.equal(result.status, 'ok');
  assert.ok(result.score > 60 && result.score < 80, `score ${result.score}`);
  assert.equal(result.clamped, false);
  assert.ok(result.delta > 0);
});

test('a violent move is clamped to ten points and flagged volatile', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [s('x', 100), s('bluesky', 100), s('wikipedia', 100)],
    history: {
      x: twelve(20),
      bluesky: twelve(20),
      wikipedia: twelve(20),
    },
    crossSection: {
      x: [100, 0, 0, 0, 0, 0, 0],
      bluesky: [100, 0, 0, 0, 0, 0, 0],
      wikipedia: [100, 0, 0, 0, 0, 0, 0],
    },
    previousScore: 50,
  });
  assert.equal(result.clamped, true);
  assert.equal(result.score, 60);
  assert.equal(result.status, 'volatile');
});

test('a capped full page still scores but is labelled capped', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [
      s('x', 100, 100, { capped: true }),
      s('bluesky', 90),
      s('wikipedia', 12),
    ],
    history: {
      x: twelve(60),
      bluesky: twelve(50),
      wikipedia: twelve(6),
    },
    crossSection: CROSS,
    previousScore: 90,
  });
  const x = result.sources.find((source) => source.source === 'x');
  assert.ok(x);
  assert.equal(x.status, 'capped');
  assert.equal(x.appliedWeight, 0.5);
  assert.equal(result.status, 'ok');
});

test('a short history uses the cross-section and reports warming', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [s('x', 100), s('bluesky', 90), s('wikipedia', 12)],
    history: { x: [60], bluesky: [50], wikipedia: [6] },
    crossSection: CROSS,
    previousScore: null,
  });
  assert.equal(result.status, 'warming');
  assert.ok(result.sources.every((source) => source.basis === 'cross'));
  assert.ok(result.sources.every((source) => source.historySamples === 1));
});

test('without a baseline or a cross-section the score is neutral and warming', () => {
  const result = scoreTape({
    entityId: 'elon-musk',
    samples: [s('x', 100), s('bluesky', 90), s('wikipedia', 12)],
    crossSection: {},
    previousScore: null,
  });
  assert.equal(result.status, 'warming');
  assert.equal(result.score, 50);
  assert.ok(result.sources.every((source) => source.basis === 'none'));
});

test('a quiet entity with no history is thin, not neutral', () => {
  const result = scoreTape({
    entityId: 'openai',
    samples: [s('x', 0), s('bluesky', 0), s('wikipedia', 0)],
    crossSection: {},
    previousScore: null,
  });
  assert.equal(result.status, 'thin');
  assert.equal(result.score, 50);
  assert.ok(result.sources.every((source) => source.status === 'thin'));
});
