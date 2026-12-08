import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SocialTape } from '../src/tape/social.ts';

function posts(count: number): { output: { posts: unknown[] } } {
  return { output: { posts: Array.from({ length: count }, (_, index) => ({ id: index })) } };
}

function fakeFetch(counts: readonly number[]): {
  fetchImpl: typeof fetch;
  calls: { url: string; init: RequestInit | undefined }[];
} {
  let index = 0;
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const count = counts[Math.min(index, counts.length - 1)] ?? 0;
    index += 1;
    return {
      ok: true,
      status: 200,
      json: async () => posts(count),
    } as Response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test('the social tilt warms for three samples and then speaks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-social-'));
  const { fetchImpl, calls } = fakeFetch([5, 5, 5, 15]);
  const tape = await SocialTape.open({
    path: join(dir, 'social.jsonl'),
    apiKey: 'test-key',
    fetchImpl,
  });
  const start = new Date('2026-12-08T00:00:00Z');

  const first = await tape.read('trump', 'Donald Trump', start);
  assert.equal(first?.count, 5);
  assert.equal(first?.status, 'warming');
  assert.equal(first?.tilt, null);

  const second = await tape.read('trump', 'Donald Trump', new Date(start.getTime() + 3 * 3_600_000));
  assert.equal(second?.status, 'warming');
  assert.equal(second?.tilt, null);

  const third = await tape.read('trump', 'Donald Trump', new Date(start.getTime() + 6 * 3_600_000));
  assert.equal(third?.status, 'warming');
  assert.equal(third?.tilt, null);

  const fourth = await tape.read('trump', 'Donald Trump', new Date(start.getTime() + 9 * 3_600_000));
  assert.equal(fourth?.count, 15);
  assert.equal(fourth?.baseline, 5);
  assert.equal(fourth?.status, 'ok');
  assert.equal(fourth?.tilt, 1);
  assert.equal(calls.length, 4);

  const request = calls[0];
  assert.equal(request?.url, 'https://api.monid.ai/v1/run');
  assert.equal(request?.init?.method, 'POST');
  const headers = request?.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer test-key');
  const body = JSON.parse(String(request?.init?.body)) as {
    provider: string;
    endpoint: string;
    input: { query: string; limit: number };
  };
  assert.equal(body.provider, 'sft');
  assert.equal(body.endpoint, '/free/reddit/search');
  assert.equal(body.input.query, 'Donald Trump');
});

test('an index-only name does not spend a social call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-social-'));
  const { fetchImpl, calls } = fakeFetch([10]);
  const tape = await SocialTape.open({
    path: join(dir, 'social.jsonl'),
    apiKey: 'test-key',
    fetchImpl,
  });
  const reading = await tape.read('jensen-huang', 'Jensen Huang', new Date());
  assert.equal(reading, null);
  assert.equal(calls.length, 0);
});

test('a failed social call is degraded and waits before retrying', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-social-'));
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return { ok: false, status: 429, json: async () => ({}) } as Response;
  }) as typeof fetch;
  const tape = await SocialTape.open({
    path: join(dir, 'social.jsonl'),
    apiKey: 'test-key',
    fetchImpl,
  });
  const start = new Date('2026-12-08T00:00:00Z');
  const first = await tape.read('trump', 'Donald Trump', start);
  assert.equal(first?.status, 'degraded');
  assert.match(first?.error ?? '', /HTTP 429/);
  await tape.read('trump', 'Donald Trump', new Date(start.getTime() + 30 * 60_000));
  assert.equal(calls, 1);
});
