/**
 * X search through TwexAPI, read only.
 *
 * The vendor answers a POST to `/twitter/advanced_search/page` with a page of
 * tweets and a cursor. It allows one request every five seconds, so the adapter
 * gates every call and retries a 429 once after the vendor's stated wait. The
 * key is sent as a Bearer token and is never placed in a URL or a log line.
 *
 * This adapter is a source for the experimental tape, not for the signed daily
 * index. It is deliberately separate from `twitter.ts`, which speaks a different
 * vendor's `x-api-key` protocol and feeds the display-only panel.
 */

import type { TapePost } from '../tape/sample.ts';

const API_BASE = 'https://api.twexapi.io';
const SEARCH_PATH = '/twitter/advanced_search/page';

/** The vendor's default page is twenty tweets. */
export const TWEX_PAGE_SIZE = 20;

/** The vendor's documented interval. A little margin avoids a clock-skew 429. */
export const TWEX_INTERVAL_MS = 5_200;

const RETRY_MS = 5_000;

export const TWEX_KEY_ENV = 'TWEXAPI_KEY';

export type TwexErrorKind = 'not-configured' | 'request-failed' | 'malformed' | 'rate-limited';

export class TwexError extends Error {
  readonly kind: TwexErrorKind;

  constructor(kind: TwexErrorKind, message: string) {
    super(message);
    this.name = 'TwexError';
    this.kind = kind;
  }
}

export interface TwexPage {
  readonly posts: readonly TapePost[];
  readonly hasNextPage: boolean;
  readonly nextCursor: string | null;
  readonly fetchedAt: Date;
}

export interface TwexOptions {
  readonly apiKey: string;
  readonly term: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
  readonly cursor?: string | null;
  /** Tests pass zero so the suite is not paced by the vendor. */
  readonly minIntervalMs?: number;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function count(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
}

function isoDate(value: string | null): string | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Reads one tweet, or null when it cannot be attributed or timed. */
export function parseTweet(raw: unknown): TapePost | null {
  if (raw === null || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = text(row['id'] ?? row['tweet_id']);
  const user = row['user'];
  if (id === null || user === null || typeof user !== 'object') return null;
  const account = user as Record<string, unknown>;
  const author = text(account['screen_name'] ?? account['username'] ?? account['name']);
  const authorId = text(account['id'] ?? account['user_id']) ?? author;
  if (author === null || authorId === null) return null;
  const createdAt = isoDate(
    text(row['created_at_datetime']) ?? text(row['created_at']),
  );
  if (createdAt === null) return null;
  const body = (text(row['full_text']) ?? text(row['text']) ?? '').replace(/\s+/g, ' ').trim();
  if (body === '') return null;
  const retweeted = row['retweeted_tweet'];
  return {
    id,
    author,
    authorId,
    text: body,
    createdAt,
    likes: count(row['favorite_count']),
    reposts: count(row['retweet_count']),
    replies: count(row['reply_count']),
    quotes: count(row['quote_count']),
    isRetweet: row['is_retweet'] === true || (retweeted !== null && retweeted !== undefined),
    isPromoted: row['is_paid_promotion'] === true,
  };
}

function parsePage(body: string): Omit<TwexPage, 'fetchedAt'> {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new TwexError('malformed', 'twex response is not JSON');
  }
  if (payload === null || typeof payload !== 'object') {
    throw new TwexError('malformed', 'twex response is not an object');
  }
  const page = payload as Record<string, unknown>;
  const code = page['code'];
  if (typeof code === 'number' && code !== 200) {
    throw new TwexError('request-failed', text(page['msg']) ?? `twex returned code ${code}`);
  }
  const data = page['data'];
  let rows: unknown[];
  if (Array.isArray(data)) {
    rows = data;
  } else if (data !== null && typeof data === 'object') {
    const tweets = (data as Record<string, unknown>)['tweets'];
    if (!Array.isArray(tweets)) {
      throw new TwexError('malformed', 'twex response has no tweet array');
    }
    rows = tweets;
  } else {
    throw new TwexError('malformed', 'twex response has no data');
  }
  const posts: TapePost[] = [];
  for (const row of rows) {
    const post = parseTweet(row);
    if (post !== null) posts.push(post);
  }
  return {
    posts,
    hasNextPage: page['has_next_page'] === true,
    nextCursor: text(page['next_cursor']),
  };
}

let lastRequestAt = 0;

async function awaitSlot(intervalMs: number): Promise<void> {
  if (intervalMs <= 0) {
    lastRequestAt = Date.now();
    return;
  }
  const wait = lastRequestAt + intervalMs - Date.now();
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastRequestAt = Date.now();
}

function retryAfterMs(message: string): number {
  const match = /wait\s+([\d.]+)\s+seconds?/i.exec(message);
  if (match !== null) {
    const seconds = Number(match[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000) + 100;
    }
  }
  return RETRY_MS;
}

/** Fetches one latest-search page for a term. */
export async function fetchTwexPage(options: TwexOptions): Promise<TwexPage> {
  const apiKey = options.apiKey.trim();
  if (apiKey === '') {
    throw new TwexError('not-configured', `${TWEX_KEY_ENV} is not set`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const intervalMs = options.minIntervalMs ?? TWEX_INTERVAL_MS;
  const url = `${API_BASE}${SEARCH_PATH}`;
  const body = JSON.stringify({
    searchTerms: [options.term],
    sortBy: 'Latest',
    ...(options.cursor === null || options.cursor === undefined
      ? {}
      : { next_cursor: options.cursor }),
  });

  const request = async (): Promise<Response> => {
    await awaitSlot(intervalMs);
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
    });
    // Pace from the response, not the request start. The vendor counts the
    // interval from when it answered, so a slow request otherwise leaves less
    // than five seconds before the next one and earns a 429.
    lastRequestAt = Date.now();
    return response;
  };

  let response: Response;
  try {
    response = await request();
    if (response.status === 429) {
      const message = await response.text();
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs(message)));
      response = await request();
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TwexError('request-failed', `twex request failed: ${detail}`);
  }

  if (!response.ok) {
    throw new TwexError('request-failed', `twex request returned HTTP ${response.status}`);
  }
  const parsed = parsePage(await response.text());
  return { ...parsed, fetchedAt: options.now?.() ?? new Date() };
}
