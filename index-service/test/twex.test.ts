import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchTwexPage, parseTweet, TwexError } from '../src/adapters/twex.ts';

function tweet(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '2129401382642032976',
    tweet_id: '2129401382642032976',
    full_text: 'Elon Musk posted about the launch',
    text: 'Elon Musk posted about the launch',
    created_at_datetime: '2026-12-06T02:23:46.000Z',
    created_at: 'Sun Dec 06 02:23:46 +0000 2026',
    favorite_count: 7,
    retweet_count: 2,
    reply_count: 1,
    quote_count: 3,
    view_count: '120',
    retweeted_tweet: null,
    is_paid_promotion: false,
    user: { id: '44196397', screen_name: 'elonmusk', name: 'Elon Musk' },
    ...overrides,
  };
}

function page(rows: unknown[], overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      code: 200,
      msg: 'success',
      data: rows,
      has_next_page: false,
      next_cursor: null,
      ...overrides,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('a tweet becomes a tape post with its author and engagement', () => {
  const post = parseTweet(tweet());
  assert.ok(post);
  assert.equal(post.id, '2129401382642032976');
  assert.equal(post.author, 'elonmusk');
  assert.equal(post.authorId, '44196397');
  assert.equal(post.text, 'Elon Musk posted about the launch');
  assert.equal(post.createdAt, '2026-12-06T02:23:46.000Z');
  assert.equal(post.likes, 7);
  assert.equal(post.reposts, 2);
  assert.equal(post.replies, 1);
  assert.equal(post.quotes, 3);
  assert.equal(post.isRetweet, false);
  assert.equal(post.isPromoted, false);
});

test('a retweet or promoted post is flagged so the sampler can drop it', () => {
  const retweet = parseTweet(tweet({ retweeted_tweet: { id: '1' } }));
  assert.equal(retweet?.isRetweet, true);
  const promoted = parseTweet(tweet({ is_paid_promotion: true }));
  assert.equal(promoted?.isPromoted, true);
});

test('a tweet without an author, time or body is dropped', () => {
  assert.equal(parseTweet(tweet({ user: null })), null);
  assert.equal(parseTweet(tweet({ created_at_datetime: null, created_at: null })), null);
  assert.equal(parseTweet(tweet({ text: null, full_text: '   ' })), null);
  assert.equal(parseTweet(null), null);
});

test('the request is a paced POST with a Bearer key and a Latest search', async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    seen.push({ url: String(input), init });
    return page([tweet()]);
  };
  const result = await fetchTwexPage({
    apiKey: 'twitterx_test',
    term: 'Elon Musk',
    fetchImpl: fakeFetch,
    minIntervalMs: 0,
  });
  const request = seen[0];
  assert.ok(request);
  assert.equal(request.url, 'https://api.twexapi.io/twitter/advanced_search/page');
  assert.equal(request.init?.method, 'POST');
  const headers = request.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer twitterx_test');
  assert.deepEqual(JSON.parse(String(request.init?.body)), {
    searchTerms: ['Elon Musk'],
    sortBy: 'Latest',
  });
  assert.equal(result.posts.length, 1);
  assert.equal(result.hasNextPage, false);
  assert.equal(result.nextCursor, null);
});

test('a 429 is retried once after the vendor wait', async () => {
  let calls = 0;
  const fakeFetch: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        JSON.stringify({
          code: 429,
          msg: 'Rate limit exceeded. Please wait 0 seconds before next request.',
          data: [],
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      );
    }
    return page([tweet()]);
  };
  const result = await fetchTwexPage({
    apiKey: 'twitterx_test',
    term: 'Elon Musk',
    fetchImpl: fakeFetch,
    minIntervalMs: 0,
  });
  assert.equal(calls, 2);
  assert.equal(result.posts.length, 1);
});

test('a missing key fails as not configured', async () => {
  await assert.rejects(
    () =>
      fetchTwexPage({
        apiKey: '   ',
        term: 'Elon Musk',
        fetchImpl: (async () => page([])) as typeof fetch,
        minIntervalMs: 0,
      }),
    (error: unknown) => error instanceof TwexError && error.kind === 'not-configured',
  );
});

test('a non-200 code is a request failure, not a silent empty page', async () => {
  await assert.rejects(
    () =>
      fetchTwexPage({
        apiKey: 'twitterx_test',
        term: 'Elon Musk',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ code: 401, msg: 'bad key', data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
        minIntervalMs: 0,
      }),
    (error: unknown) => error instanceof TwexError && error.kind === 'request-failed',
  );
});

test('malformed JSON is a malformed response', async () => {
  await assert.rejects(
    () =>
      fetchTwexPage({
        apiKey: 'twitterx_test',
        term: 'Elon Musk',
        fetchImpl: (async () =>
          new Response('<html>oops</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })) as typeof fetch,
        minIntervalMs: 0,
      }),
    (error: unknown) => error instanceof TwexError && error.kind === 'malformed',
  );
});
