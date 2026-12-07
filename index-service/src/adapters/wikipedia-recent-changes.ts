/**
 * Wikipedia recent changes for the tape.
 *
 * This is the slow corroborating source: an edit is a human act that is hard to
 * buy at volume, but most entities go minutes without one. The API is keyless
 * and returns the whole window, so this source is never extrapolated. Bots and
 * minor edits are excluded in the query and again by the sampler.
 */

import type { WikipediaEdit } from '../tape/sample.ts';
import { fetchText } from './http.ts';

const API = 'https://en.wikipedia.org/w/api.php';

export const WIKIPEDIA_RC_LIMIT = 500;

export class RecentChangesError extends Error {
  readonly kind: 'request-failed' | 'malformed';

  constructor(kind: RecentChangesError['kind'], message: string) {
    super(message);
    this.name = 'RecentChangesError';
    this.kind = kind;
  }
}

export interface RecentChangesPage {
  readonly edits: readonly WikipediaEdit[];
  readonly capped: boolean;
  readonly fetchedAt: Date;
}

export interface RecentChangesOptions {
  readonly article: string;
  /** End of the window; the tick's timestamp. */
  readonly now: Date;
  readonly windowSec: number;
  readonly fetchImpl?: typeof fetch;
  readonly limit?: number;
}

function parse(body: string): Omit<RecentChangesPage, 'fetchedAt'> {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new RecentChangesError('malformed', 'wikipedia response is not JSON');
  }
  if (payload === null || typeof payload !== 'object') {
    throw new RecentChangesError('malformed', 'wikipedia response is not an object');
  }
  const root = payload as Record<string, unknown>;
  const query = root['query'];
  if (query === null || typeof query !== 'object') {
    // A page outside the API's title space can answer with an error object.
    throw new RecentChangesError('malformed', 'wikipedia response has no query');
  }
  const rows = (query as Record<string, unknown>)['recentchanges'];
  if (!Array.isArray(rows)) {
    throw new RecentChangesError('malformed', 'wikipedia response has no recentchanges');
  }
  const edits: WikipediaEdit[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    const entry = row as Record<string, unknown>;
    const user = entry['user'];
    const timestamp = entry['timestamp'];
    if (typeof user !== 'string' || user.trim() === '') continue;
    if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) continue;
    edits.push({ user: user.trim(), timestamp });
  }
  return { edits, capped: root['continue'] !== undefined };
}

/** Fetches the edits made to one article inside the trailing window. */
export async function fetchRecentChanges(options: RecentChangesOptions): Promise<RecentChangesPage> {
  const article = options.article.trim();
  if (article === '') {
    throw new RecentChangesError('malformed', 'wikipedia article is empty');
  }
  const url = new URL(API);
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'recentchanges');
  url.searchParams.set('rctitle', article);
  url.searchParams.set('rcprop', 'title|timestamp|user');
  url.searchParams.set('rcshow', '!bot|!minor');
  url.searchParams.set('rclimit', String(options.limit ?? WIKIPEDIA_RC_LIMIT));
  url.searchParams.set('rcstart', options.now.toISOString());
  url.searchParams.set(
    'rcend',
    new Date(options.now.getTime() - options.windowSec * 1000).toISOString(),
  );
  url.searchParams.set('format', 'json');

  let body: string;
  try {
    body = await fetchText(url.toString(), options.fetchImpl ?? fetch);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RecentChangesError('request-failed', `wikipedia request failed: ${detail}`);
  }
  return { ...parse(body), fetchedAt: new Date() };
}
