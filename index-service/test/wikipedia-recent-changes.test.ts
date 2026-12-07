import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchRecentChanges,
  RecentChangesError,
} from '../src/adapters/wikipedia-recent-changes.ts';

const NOW = new Date('2026-12-06T02:25:00.000Z');

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('the query asks for the exact article, window and no bots or minor edits', async () => {
  let seen: string | null = null;
  const fakeFetch: typeof fetch = async (input) => {
    seen = String(input);
    return response({
      query: {
        recentchanges: [
          { title: 'Elon Musk', user: 'Alice', timestamp: '2026-12-06T02:24:00.000Z' },
          { title: 'Elon Musk', user: '', timestamp: '2026-12-06T02:23:00.000Z' },
        ],
      },
    });
  };

  const result = await fetchRecentChanges({
    article: 'Elon_Musk',
    now: NOW,
    windowSec: 300,
    fetchImpl: fakeFetch,
  });

  assert.ok(seen);
  const url = new URL(seen);
  assert.equal(url.searchParams.get('action'), 'query');
  assert.equal(url.searchParams.get('list'), 'recentchanges');
  assert.equal(url.searchParams.get('rctitle'), 'Elon_Musk');
  assert.equal(url.searchParams.get('rcprop'), 'title|timestamp|user');
  assert.equal(url.searchParams.get('rcshow'), '!bot|!minor');
  assert.equal(url.searchParams.get('rclimit'), '500');
  assert.equal(url.searchParams.get('rcstart'), '2026-12-06T02:25:00.000Z');
  assert.equal(url.searchParams.get('rcend'), '2026-12-06T02:20:00.000Z');
  assert.equal(url.searchParams.get('format'), 'json');

  assert.equal(result.edits.length, 1);
  assert.deepEqual(result.edits[0], {
    user: 'Alice',
    timestamp: '2026-12-06T02:24:00.000Z',
  });
  assert.equal(result.capped, false);
});

test('a continuation token marks the edit list capped', async () => {
  const fakeFetch: typeof fetch = async () =>
    response({
      query: { recentchanges: [] },
      continue: { rccontinue: '20261206022500|123' },
    });
  const result = await fetchRecentChanges({
    article: 'OpenAI',
    now: NOW,
    windowSec: 300,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.capped, true);
});

test('malformed JSON and a missing query are rejected', async () => {
  const badJson: typeof fetch = async () =>
    new Response('<html>oops</html>', { status: 200 });
  await assert.rejects(
    () =>
      fetchRecentChanges({
        article: 'OpenAI',
        now: NOW,
        windowSec: 300,
        fetchImpl: badJson,
      }),
    (error: unknown) => error instanceof RecentChangesError && error.kind === 'malformed',
  );

  const noQuery: typeof fetch = async () => response({ batchcomplete: '' });
  await assert.rejects(
    () =>
      fetchRecentChanges({
        article: 'OpenAI',
        now: NOW,
        windowSec: 300,
        fetchImpl: noQuery,
      }),
    (error: unknown) => error instanceof RecentChangesError && error.kind === 'malformed',
  );
});
