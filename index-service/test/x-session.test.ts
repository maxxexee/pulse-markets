import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  fetchXSessionPage,
  loadXSession,
  parseLegacySearch,
  parseSearchPayload,
  XSessionError,
} from '../src/adapters/x-session.ts';

function payload(text: string): unknown {
  return {
    data: {
      search_by_raw_query: {
        search_timeline: {
          timeline: {
            instructions: [
              { type: 'TimelineClearCache' },
              {
                type: 'TimelineAddEntries',
                entries: [
                  {
                    entryId: 'tweet-1',
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            __typename: 'Tweet',
                            rest_id: '1',
                            core: {
                              user_results: {
                                result: { rest_id: 'u1', core: { screen_name: 'alice' } },
                              },
                            },
                            legacy: {
                              id_str: '1',
                              full_text: text,
                              created_at: 'Mon Dec 08 00:00:00 +0000 2026',
                              favorite_count: 4,
                              retweet_count: 2,
                              reply_count: 1,
                              quote_count: 0,
                            },
                          },
                        },
                      },
                    },
                  },
                  { entryId: 'cursor-bottom', content: { cursorType: 'Bottom' } },
                ],
              },
            ],
          },
        },
      },
    },
  };
}

test('loads a saved session and rejects an incomplete one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-x-session-'));
  const good = join(dir, 'good.json');
  await writeFile(good, JSON.stringify({ authToken: 'token', ct0: 'csrf', savedAt: 'now' }));
  const session = await loadXSession(good);
  assert.equal(session?.authToken, 'token');
  assert.equal(session?.ct0, 'csrf');

  const bad = join(dir, 'bad.json');
  await writeFile(bad, JSON.stringify({ authToken: 'token' }));
  assert.equal(await loadXSession(bad), null);
  assert.equal(await loadXSession(join(dir, 'missing.json')), null);
});

test('parses tweets and skips cursors', () => {
  const posts = parseSearchPayload(payload('hello   world'));
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.author, 'alice');
  assert.equal(posts[0]?.text, 'hello world');
  assert.equal(posts[0]?.likes, 4);
  assert.equal(posts[0]?.createdAt, '2026-12-08T00:00:00.000Z');
});

test('sends the session cookies and the operation id', async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload('from the session')),
    } as Response;
  }) as typeof fetch;

  const page = await fetchXSessionPage({
    session: { authToken: 'token', ct0: 'csrf', savedAt: null },
    term: 'Elon Musk',
    queryId: 'op-id',
    fetchImpl,
    minIntervalMs: 0,
    now: () => new Date('2026-12-08T01:00:00Z'),
  });

  assert.equal(page.posts[0]?.text, 'from the session');
  assert.equal(calls[0]?.url, 'https://x.com/i/api/graphql/op-id/SearchTimeline');
  const headers = calls[0]?.init?.headers as Record<string, string>;
  assert.match(headers.cookie ?? '', /auth_token=token/);
  assert.equal(headers['x-csrf-token'], 'csrf');
  const body = JSON.parse(String(calls[0]?.init?.body)) as {
    variables: { rawQuery: string };
  };
  assert.equal(body.variables.rawQuery, 'Elon Musk');
});

test('parses the legacy statuses payload', () => {
  const posts = parseLegacySearch({
    statuses: [
      {
        id_str: '9',
        full_text: 'legacy  text',
        created_at: 'Mon Dec 08 00:00:00 +0000 2026',
        favorite_count: 3,
        retweet_count: 1,
        reply_count: 0,
        quote_count: 0,
        user: { id_str: 'u2', screen_name: 'bob' },
      },
      { id_str: '10' },
    ],
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.author, 'bob');
  assert.equal(posts[0]?.text, 'legacy text');
});

test('a refused session is reported as expired', async () => {
  const fetchImpl = (async () =>
    ({ ok: false, status: 403, text: async () => '{}' }) as Response) as typeof fetch;
  await assert.rejects(
    fetchXSessionPage({
      session: { authToken: 'token', ct0: 'csrf', savedAt: null },
      term: 'Elon Musk',
      queryId: 'op-id',
      fetchImpl,
      minIntervalMs: 0,
    }),
    (error: unknown) =>
      error instanceof XSessionError && error.kind === 'session-expired',
  );
});
