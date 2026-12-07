import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NewsTape } from '../src/tape/news.ts';

function feed(count: number): string {
  const items = Array.from(
    { length: count },
    (_, index) =>
      `<item><pubDate>${new Date(Date.parse('2026-12-07T13:00:00Z') + index * 60_000).toUTCString()}</pubDate></item>`,
  ).join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>n</title>${items}</channel></rss>`;
}

function stub(counts: readonly number[]): { fetchImpl: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async (): Promise<Response> => {
    const count = counts[Math.min(calls, counts.length - 1)] ?? 0;
    calls += 1;
    return new Response(feed(count), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls: () => calls };
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-news-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('one reading per clock hour, reused for the rest of the hour', async () => {
  await withDir(async (dir) => {
    const mock = stub([10]);
    const tape = await NewsTape.open(join(dir, 'news.jsonl'), mock.fetchImpl);
    const first = await tape.read('nvidia', 'Nvidia', new Date('2026-12-07T10:05:00Z'));
    const second = await tape.read('nvidia', 'Nvidia', new Date('2026-12-07T10:40:00Z'));
    assert.equal(first.count, 10);
    assert.equal(second.count, 10);
    assert.equal(second.hour, '2026-12-07T10:00:00.000Z');
    assert.equal(mock.calls(), 1);
  });
});

test('the tilt speaks only after six hourly readings', async () => {
  await withDir(async (dir) => {
    const mock = stub([10, 10, 10, 10, 10, 10, 30]);
    const tape = await NewsTape.open(join(dir, 'news.jsonl'), mock.fetchImpl);
    const start = Date.parse('2026-12-07T10:05:00Z');
    const readings = [];
    for (let hour = 0; hour < 7; hour += 1) {
      readings.push(await tape.read('nvidia', 'Nvidia', new Date(start + hour * 3_600_000)));
    }
    assert.equal(readings[0]?.status, 'warming');
    assert.equal(readings[5]?.status, 'warming');
    const live = readings[6];
    assert.equal(live?.status, 'ok');
    assert.equal(live?.baseline, 10);
    assert.equal(live?.z, 4);
    assert.ok((live?.tilt ?? 0) > 0.9);
    assert.equal(live?.samples, 6);
  });
});

test('a count under the floor stays quiet even with a baseline', async () => {
  await withDir(async (dir) => {
    const mock = stub([10, 10, 10, 10, 10, 10, 1]);
    const tape = await NewsTape.open(join(dir, 'news.jsonl'), mock.fetchImpl);
    const start = Date.parse('2026-12-07T10:05:00Z');
    for (let hour = 0; hour < 6; hour += 1) {
      await tape.read('nvidia', 'Nvidia', new Date(start + hour * 3_600_000));
    }
    const thin = await tape.read('nvidia', 'Nvidia', new Date(start + 6 * 3_600_000));
    assert.equal(thin.status, 'thin');
    assert.equal(thin.tilt, null);
  });
});

test('the baseline survives a restart', async () => {
  await withDir(async (dir) => {
    const path = join(dir, 'news.jsonl');
    const first = stub([12]);
    const tape = await NewsTape.open(path, first.fetchImpl);
    await tape.read('nvidia', 'Nvidia', new Date('2026-12-07T10:05:00Z'));

    const never = (async (): Promise<Response> => {
      throw new Error('the reopened tape should not refetch this hour');
    }) as unknown as typeof fetch;
    const reopened = await NewsTape.open(path, never);
    const reading = await reopened.read('nvidia', 'Nvidia', new Date('2026-12-07T10:50:00Z'));
    assert.equal(reading.count, 12);
    assert.equal(reading.samples, 0);
  });
});

test('a refused request is degraded and does not hammer the feed', async () => {
  await withDir(async (dir) => {
    let calls = 0;
    const denied = (async (): Promise<Response> => {
      calls += 1;
      return new Response('nope', { status: 400 });
    }) as unknown as typeof fetch;
    const tape = await NewsTape.open(join(dir, 'news.jsonl'), denied);
    const first = await tape.read('nvidia', 'Nvidia', new Date('2026-12-07T10:05:00Z'));
    assert.equal(first.status, 'degraded');
    assert.match(first.error ?? '', /HTTP 400/);
    const second = await tape.read('nvidia', 'Nvidia', new Date('2026-12-07T10:06:00Z'));
    assert.equal(second.status, 'degraded');
    assert.equal(calls, 1);
  });
});
