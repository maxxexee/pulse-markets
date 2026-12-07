import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { IndexSnapshot } from '@pulse/index-core/snapshot.ts';
import {
  anchorFor,
  dataAgeHours,
  readAnchorSnapshot,
  ANCHOR_MAX_AGE_HOURS,
} from '../src/tape/anchor.ts';

/**
 * The published 2026-12-04 Nvidia row, reduced to what the anchor reads: three
 * signal weights and one score per signal.
 */
function snapshot(overrides: Record<string, unknown> = {}): IndexSnapshot {
  return {
    schema: 'pulse.index.snapshot/4',
    epochDay: '2026-12-05',
    generatedAt: '2026-12-06T16:26:25.572Z',
    definitionId: 'pulse-attention-v6',
    definition: {
      signals: [
        { id: 'wikipedia-pageviews', weight: 0.6 },
        { id: 'wikipedia-pageviews-global', weight: 0.15 },
        { id: 'hacker-news-stories', weight: 0.25 },
      ],
    },
    series: [
      {
        id: 'wikipedia-pageviews',
        entities: [{ status: 'scored', entityId: 'nvidia', score: 86.8 }],
      },
      {
        id: 'wikipedia-pageviews-global',
        entities: [{ status: 'scored', entityId: 'nvidia', score: 81.88 }],
      },
      {
        id: 'hacker-news-stories',
        entities: [{ status: 'scored', entityId: 'nvidia', score: 68.86 }],
      },
    ],
    ...overrides,
  } as unknown as IndexSnapshot;
}

const source = { snapshot: snapshot(), source: 'local' as const, signer: 'key' };
const NOW = new Date('2026-12-07T14:43:00Z');

test('the level is the weighted mean under the published definition', () => {
  const reading = anchorFor(source, 'nvidia', NOW);
  assert.equal(reading?.score, 81.58);
  assert.equal(reading?.signals, 3);
  assert.equal(reading?.day, '2026-12-05');
  assert.equal(reading?.signer, 'key');
});

test('a signal that did not score is left out of the mean', () => {
  const partial = snapshot({
    series: [
      { id: 'wikipedia-pageviews', entities: [{ status: 'scored', entityId: 'nvidia', score: 60 }] },
      {
        id: 'hacker-news-stories',
        entities: [{ status: 'insufficient-data', entityId: 'nvidia', score: null }],
      },
    ],
  } as unknown as Record<string, unknown>);
  const reading = anchorFor({ ...source, snapshot: partial }, 'nvidia', NOW);
  assert.equal(reading?.score, 60);
  assert.equal(reading?.signals, 1);
});

test('an entity with no scored signal has no anchor', () => {
  assert.equal(anchorFor(source, 'openai', NOW), null);
});

test('age is measured from the end of the epoch day, not the file timestamp', () => {
  assert.equal(dataAgeHours('2026-12-05', NOW), 38.71666666666667);
  assert.equal(anchorFor(source, 'nvidia', NOW)?.stale, false);
  const later = new Date('2026-12-08T01:00:00Z');
  assert.equal(anchorFor(source, 'nvidia', later)?.stale, true);
  assert.equal(ANCHOR_MAX_AGE_HOURS, 48);
});

test('the newest local snapshot is read when latest.json is absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-anchor-'));
  try {
    await writeFile(
      join(dir, '2026-12-05.json'),
      JSON.stringify({ snapshot: snapshot(), attestation: { publicKey: 'signer-a' } }),
      'utf8',
    );
    const read = await readAnchorSnapshot({ snapshotsDir: dir, now: NOW, indexUrl: null });
    assert.equal(read?.snapshot.epochDay, '2026-12-05');
    assert.equal(read?.source, 'local');
    assert.equal(read?.signer, 'signer-a');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
