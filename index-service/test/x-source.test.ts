import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchSocialPanel, fetchSocialTopics } from '../src/adapters/twitter.ts';
import { fetchXTrends } from '../src/adapters/x-trends.ts';
import { xSource } from '../src/adapters/x-source.ts';

test('no implicit fallback, and a raw injected key stays on the legacy host', async () => {
  assert.equal(xSource({}), null);
  assert.deepEqual(xSource({ BLIPBIRD_API_KEY: ' ', TWITTERAPI_IO_KEY: ' old ' }), {
    apiKey: 'old', provider: 'twitterapi',
  });
  await fetchXTrends({
    apiKey: 'old',
    fetchImpl: async (url) => {
      assert.equal(new URL(String(url)).origin, 'https://api.twitterapi.io');
      return Response.json({ trends: [] });
    },
  });
});

test('one selection covers trends and both search pages without forwarding the old key', async () => {
  const source = xSource({ BLIPBIRD_API_KEY: ' new ', TWITTERAPI_IO_KEY: 'old' });
  assert.ok(source);
  const seen: URL[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    seen.push(url);
    assert.equal(url.origin, 'https://api.blipbird.com');
    assert.equal(new Headers(init?.headers).get('x-api-key'), 'new');
    assert.equal(init?.redirect, 'error');
    if (url.pathname === '/twitter/trends') {
      assert.equal(url.searchParams.get('woeid'), '1');
      return Response.json({ trends: [{ trend: { name: 'topic', rank: 1 } }] });
    }
    assert.equal(url.pathname, '/twitter/tweet/advanced_search');
    assert.equal(url.searchParams.get('query'), 'topic');
    return Response.json({
      tweets: [{ id: '42', createdAt: '2026-12-01T00:00:00Z', author: { userName: 'alice' } }],
      has_next_page: seen.length === 2,
      next_cursor: 'next+page',
    });
  };
  const result = await fetchXTrends({ ...source, fetchImpl });
  assert.deepEqual(result.trends, [{ name: 'topic', rank: 1 }]);
  const panel = await fetchSocialPanel({ ...source, fetchImpl, query: 'topic', now: new Date() });
  assert.equal(panel.posts.length, 1);
  assert.equal(seen.length, 3);
  assert.equal(seen[2]?.searchParams.get('cursor'), 'next+page');
});

test('a provider error cannot replace the panel with a successful empty page', async () => {
  await assert.rejects(fetchSocialPanel({
    apiKey: 'fake', provider: 'blipbird', now: new Date(), query: 'topic',
    fetchImpl: async () => Response.json({ tweets: [], status: 'error' }),
  }), /provider returned an error/);
});

test('the per-topic strip uses the selected source too', async () => {
  const source = xSource({ BLIPBIRD_API_KEY: 'test' });
  assert.ok(source);
  const panels = await fetchSocialTopics({
    ...source,
    now: new Date(),
    topics: [{ key: 'example', label: 'Example', query: 'Example' }],
    retryMs: 0,
    fetchImpl: async (input, init) => {
      assert.equal(new URL(String(input)).host, 'api.blipbird.com');
      assert.equal(new Headers(init?.headers).get('x-api-key'), 'test');
      return Response.json({ tweets: [] });
    },
  });
  assert.ok(panels['example']);
});
