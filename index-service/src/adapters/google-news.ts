/**
 * Google News article counts for the tape.
 *
 * The public RSS search feed answers without a key and counts articles rather
 * than posts: somebody has to publish for the number to move, which is why this
 * is the corroborating real-world source rather than another mention counter.
 *
 * The feed stops at 100 items, so the window has to stay below that cap. One
 * hour is under it for every name in this basket; a day is not, which is why
 * the count is taken per hour and stored per hour.
 *
 * The window filter is relative to the moment of the request, so a reading is
 * "the last sixty minutes as seen at HH:MM", not a clean clock hour. The store
 * takes one reading per clock hour and keeps it fixed for that hour, so a tick
 * never changes price just because the same query was asked again.
 */

import { fetchText } from './http.ts';

const RSS = 'https://news.google.com/rss/search';

/** The feed's own window operator. One request covers roughly the last hour. */
export const NEWS_WINDOW = '1h';

/** The feed's hard cap. A window that reaches it is a lower bound, not a count. */
export const NEWS_MAX_ITEMS = 100;

export class NewsError extends Error {
  readonly kind: 'request-failed' | 'malformed';

  constructor(kind: NewsError['kind'], message: string) {
    super(message);
    this.name = 'NewsError';
    this.kind = kind;
  }
}

export interface NewsPage {
  readonly count: number;
  readonly capped: boolean;
  /** Oldest and newest publication time in the page, ISO, for the span. */
  readonly oldest: string | null;
  readonly newest: string | null;
  readonly url: string;
  readonly fetchedAt: Date;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Counts items and reads their publication times. Pure, so it is testable. */
export function parseFeed(body: string): Pick<NewsPage, 'count' | 'capped' | 'oldest' | 'newest'> {
  if (!body.includes('<rss') || !body.includes('<channel>')) {
    throw new NewsError('malformed', 'news response is not an RSS feed');
  }
  const count = body.match(/<item>/g)?.length ?? 0;
  const times = [...body.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)]
    .map((match) => Date.parse(match[1] ?? ''))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  const first = times[0];
  const last = times[times.length - 1];
  return {
    count,
    capped: count >= NEWS_MAX_ITEMS,
    oldest: first === undefined ? null : iso(first),
    newest: last === undefined ? null : iso(last),
  };
}

/**
 * One page of article headlines for a term inside the trailing window.
 *
 * A term that matches nothing answers 200 with no items, which is a real zero
 * rather than a failure. Only a transport error, a non-200 status or a body
 * that is not RSS raises.
 */
export async function fetchNewsCount(options: {
  readonly term: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: Date;
  readonly window?: string;
}): Promise<NewsPage> {
  const term = options.term.trim();
  if (term === '') throw new NewsError('malformed', 'news term is empty');
  const url = new URL(RSS);
  url.searchParams.set('q', `${term} when:${options.window ?? NEWS_WINDOW}`);
  url.searchParams.set('hl', 'en-US');
  url.searchParams.set('gl', 'US');
  url.searchParams.set('ceid', 'US:en');

  let body: string;
  try {
    body = await fetchText(url.toString(), options.fetchImpl ?? fetch);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new NewsError('request-failed', `news request failed: ${detail}`);
  }
  return {
    ...parseFeed(body),
    url: url.toString(),
    fetchedAt: options.now ?? new Date(),
  };
}
