import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readTapeHistory, readTapeTicks } from '../src/app/tape.ts';

function tick(entityId: string, at: string, indexPrice: number, anchorScore?: number) {
  return {
    tick: {
      schema: 'pulse.attention-tick/1',
      entityId,
      label: entityId,
      at,
      windowSec: 300,
      indexPrice,
      score: indexPrice / 2,
      rawScore: indexPrice / 2,
      previousScore: null,
      delta: 0,
      status: 'warming',
      divergence: 0,
      clamped: false,
      effectiveCount: 12,
      effectiveAuthors: 10,
      sources: [],
      policy: { version: 'tape-v1', windowSec: 300 },
      policyHash: 'hash',
      ...(anchorScore === undefined
        ? {}
        : {
            anchor: {
              day: '2026-12-05',
              score: anchorScore,
              ageHours: 10,
              stale: false,
              tilt: 0.2,
              band: 0.1,
              signals: 6,
              source: 'local',
              signer: null,
            },
          }),
    },
    attestation: null,
  };
}

test('the newest tick per entity is served', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-tape-'));
  const path = join(dir, 'tape.jsonl');
  try {
    await writeFile(
      path,
      [
        JSON.stringify(tick('openai', '2026-12-06T02:40:00.000Z', 100)),
        'not json',
        JSON.stringify(tick('openai', '2026-12-06T02:45:00.000Z', 106)),
        JSON.stringify(tick('nvidia', '2026-12-06T02:45:00.000Z', 98)),
      ].join('\n'),
      'utf8',
    );
    const view = await readTapeTicks(path, new Date('2026-12-06T02:46:00.000Z'));
    assert.equal(view.ticks.length, 2);
    assert.equal(view.ticks[0]?.tick.entityId, 'nvidia');
    assert.equal(view.ticks[1]?.tick.indexPrice, 106);
    assert.equal(view.ticks[1]?.ageSec, 60);
    assert.equal(view.ticks[1]?.stale, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('history is chronological, filtered to one entity, and carries the anchor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-tape-'));
  const path = join(dir, 'tape.jsonl');
  try {
    await writeFile(
      path,
      [
        JSON.stringify(tick('openai', '2026-12-06T02:40:00.000Z', 100, 48)),
        JSON.stringify(tick('openai', '2026-12-06T02:45:00.000Z', 106, 48)),
        JSON.stringify(tick('nvidia', '2026-12-06T02:45:00.000Z', 98)),
        JSON.stringify(tick('openai', '2026-12-06T02:50:00.000Z', 104, 49)),
      ].join('\n'),
      'utf8',
    );
    const history = await readTapeHistory(path, 'openai', 2);
    assert.equal(history.entityId, 'openai');
    assert.deepEqual(
      history.points.map((point) => point.at),
      ['2026-12-06T02:45:00.000Z', '2026-12-06T02:50:00.000Z'],
    );
    assert.equal(history.points[0]?.anchor, 96);
    assert.equal(history.points[1]?.indexPrice, 104);
    assert.equal(history.points[1]?.anchor, 98);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a missing tape file is an empty view, and old ticks are stale', async () => {
  const missing = await readTapeTicks('/definitely/not/a/tape.jsonl');
  assert.deepEqual(missing.ticks, []);

  const dir = await mkdtemp(join(tmpdir(), 'pulse-tape-'));
  const path = join(dir, 'tape.jsonl');
  try {
    await writeFile(path, JSON.stringify(tick('solana', '2026-12-06T02:00:00.000Z', 90)), 'utf8');
    const view = await readTapeTicks(path, new Date('2026-12-06T02:10:00.000Z'));
    assert.equal(view.ticks[0]?.stale, true);
    assert.equal(view.ticks[0]?.ageSec, 600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
