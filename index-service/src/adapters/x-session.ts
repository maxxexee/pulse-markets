/**
 * X search through a signed-in browser session.
 *
 * The vendor adapters are billed per post and were the reason the tape ran
 * without X: the Twex key answered "No available credits" on every call. This
 * adapter instead uses the cookies of an account the operator signed in with,
 * which is the same read the web client performs, and costs nothing per post.
 *
 * The session lives in `.x-session.json` (gitignored, mode 0600), written by
 * `scripts/x-login.mjs`. Cookies can expire or be revoked, so a 401/403 is
 * reported as `session-expired` and the caller drops X for that cycle rather
 * than failing the tape.
 *
 * X rotates the GraphQL operation id every few weeks. The adapter resolves it
 * from the live web bundle once a day and caches it, so a rotation does not
 * need a code change.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { TapePost } from '../tape/sample.ts';

const API_BASE = 'https://x.com';

/** The public bearer every logged-in web client sends. Not a secret. */
const WEB_BEARER =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** One search every five seconds, the same pace the vendor adapter used. */
export const X_SESSION_INTERVAL_MS = 5_200;

/** A resolved operation id is reused for a day. */
const QUERY_CACHE_MS = 24 * 60 * 60 * 1_000;

const RETRY_MS = 5_000;

/**
 * Feature flags the search timeline expects. X ignores unknown keys and
 * defaults missing ones, but a required key sent as null is rejected, so every
 * entry here is a boolean.
 */
const FEATURES = {
  rweb_video_screen_enabled: false,
  profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_profile_redirect_enabled: false,
  rweb_tipjar_consumption_enabled: false,
  verified_phone_label_enabled: false,
  creator_subscriptions_tweet_preview_api_enabled: true,
  responsive_web_graphql_timeline_navigation_enabled: true,
  responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
  premium_content_api_read_enabled: false,
  communities_web_enable_tweet_community_results_fetch: true,
  c9s_tweet_anatomy_moderator_badge_enabled: true,
  responsive_web_grok_analyze_button_fetch_trends_enabled: false,
  responsive_web_grok_analyze_post_followups_enabled: true,
  responsive_web_jetfuel_frame: false,
  responsive_web_grok_share_attachment_enabled: true,
  articles_preview_enabled: true,
  responsive_web_edit_tweet_api_enabled: true,
  graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
  view_counts_everywhere_api_enabled: true,
  longform_notetweets_consumption_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true,
  tweet_awards_web_tipping_enabled: false,
  responsive_web_grok_show_grok_translated_post: false,
  responsive_web_grok_analysis_button_from_backend: true,
  creator_subscriptions_quote_tweet_preview_enabled: false,
  freedom_of_speech_not_reach_fetch_enabled: true,
  standardized_nudges_misinfo: true,
  tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  longform_notetweets_rich_text_read_enabled: true,
  longform_notetweets_inline_media_enabled: true,
  responsive_web_grok_image_annotation_enabled: true,
  responsive_web_grok_community_note_auto_translation_is_enabled: false,
  responsive_web_enhance_cards_enabled: false,
} as const;

export type XSessionErrorKind =
  | 'not-configured'
  | 'session-expired'
  | 'rate-limited'
  | 'request-failed'
  | 'malformed'
  | 'query-id';

export class XSessionError extends Error {
  readonly kind: XSessionErrorKind;

  constructor(kind: XSessionErrorKind, message: string) {
    super(message);
    this.name = 'XSessionError';
    this.kind = kind;
  }
}

export interface XSession {
  readonly authToken: string;
  readonly ct0: string;
  readonly savedAt: string | null;
}

export interface XSessionPage {
  readonly posts: readonly TapePost[];
  readonly fetchedAt: Date;
  /** Null when the read used the legacy search endpoint. */
  readonly queryId: string | null;
}

export interface XSessionOptions {
  readonly session: XSession;
  readonly term: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
  /** Cached operation id, written after discovery. */
  readonly queryCachePath?: string;
  /** Tests pass an id instead of fetching the web bundle. */
  readonly queryId?: string;
  readonly minIntervalMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isoDate(value: string | null): string | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Reads the session file, returning null for a missing or malformed one. */
export async function loadXSession(path: string): Promise<XSession | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (record === null) return null;
  const authToken = str(record['authToken']);
  const ct0 = str(record['ct0']);
  if (authToken === null || ct0 === null) return null;
  return { authToken, ct0, savedAt: str(record['savedAt']) };
}

function tweetFromResult(raw: unknown): TapePost | null {
  let node = asRecord(raw);
  if (node === null) return null;
  // Promoted and age-restricted posts arrive wrapped.
  if (node['__typename'] === 'TweetWithVisibilityResults') {
    node = asRecord(node['tweet']);
    if (node === null) return null;
  }
  const legacy = asRecord(node['legacy']);
  if (legacy === null) return null;
  const id = str(legacy['id_str']) ?? str(node['rest_id']);
  const createdAt = isoDate(str(legacy['created_at']));
  if (id === null || createdAt === null) return null;

  const user = asRecord(asRecord(asRecord(node['core'])?.['user_results'])?.['result']);
  const userCore = asRecord(user?.['core']);
  const userLegacy = asRecord(user?.['legacy']);
  const author = str(userCore?.['screen_name']) ?? str(userLegacy?.['screen_name']);
  const authorId = str(user?.['rest_id']) ?? str(userLegacy?.['id_str']) ?? author;
  if (author === null || authorId === null) return null;

  const note = asRecord(asRecord(node['note_tweet'])?.['note_tweet_results']);
  const noteText = str(asRecord(note?.['result'])?.['text']);
  const body = (noteText ?? str(legacy['full_text']) ?? '').replace(/\s+/g, ' ').trim();
  if (body === '') return null;

  return {
    id,
    author,
    authorId,
    text: body,
    createdAt,
    likes: num(legacy['favorite_count']),
    reposts: num(legacy['retweet_count']),
    replies: num(legacy['reply_count']),
    quotes: num(legacy['quote_count']),
    isRetweet: asRecord(legacy['retweeted_status_result']) !== null,
    isPromoted: false,
  };
}

/** Walks the GraphQL timeline instructions and returns the tweet nodes. */
export function parseSearchPayload(payload: unknown): TapePost[] {
  const data = asRecord(asRecord(payload)?.['data']);
  const search = asRecord(asRecord(data?.['search_by_raw_query'])?.['search_timeline']);
  const list = asRecord(search?.['timeline'])?.['instructions'];
  if (!Array.isArray(list)) {
    throw new XSessionError('malformed', 'x search response has no timeline instructions');
  }
  const posts: TapePost[] = [];
  const seen = new Set<string>();
  for (const instruction of list) {
    const timelineEntries = asRecord(instruction)?.['entries'];
    if (!Array.isArray(timelineEntries)) continue;
    for (const entry of timelineEntries) {
      const content = asRecord(asRecord(entry)?.['content']);
      const results = asRecord(asRecord(content?.['itemContent'])?.['tweet_results']);
      if (results === null) continue;
      const post = tweetFromResult(results['result']);
      if (post !== null && !seen.has(post.id)) {
        seen.add(post.id);
        posts.push(post);
      }
    }
  }
  return posts;
}

async function readQueryCache(path: string, now: Date): Promise<string | null> {
  try {
    const parsed = asRecord(JSON.parse(await readFile(path, 'utf8')));
    const queryId = str(parsed?.['queryId']);
    const at = str(parsed?.['at']);
    if (queryId === null || at === null) return null;
    const saved = Date.parse(at);
    if (!Number.isFinite(saved) || now.getTime() - saved > QUERY_CACHE_MS) return null;
    return queryId;
  } catch {
    return null;
  }
}

async function writeQueryCache(path: string, queryId: string, now: Date): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify({ queryId, at: now.toISOString() })}\n`, 'utf8');
  } catch {
    // A cache that cannot be written costs one discovery next boot, not a read.
  }
}

/** Every script the page references, from either web client. */
function scriptUrls(html: string): string[] {
  const absolute = [...html.matchAll(/https:\/\/abs\.twimg\.com\/[^"'\s<]+?\.js/g)].map(
    (match) => match[0],
  );
  const relative = [...html.matchAll(/["'](\/(?:responsive-web|x-web)\/[^"']+?\.js)["']/g)].map(
    (match) => `https://abs.twimg.com${match[1]}`,
  );
  return [...new Set([...absolute, ...relative])];
}

async function discoverQueryId(
  fetchImpl: typeof fetch,
  session: XSession,
  now: Date,
  cachePath: string | undefined,
): Promise<string> {
  const response = await fetchImpl(`${API_BASE}/`, {
    headers: {
      'user-agent': DESKTOP_UA,
      accept: 'text/html',
      cookie: `auth_token=${session.authToken}; ct0=${session.ct0}`,
    },
  });
  if (!response.ok) {
    throw new XSessionError('query-id', `x web page returned HTTP ${response.status}`);
  }
  const queue = scriptUrls(await response.text());
  const patterns = [
    /queryId:"([A-Za-z0-9_-]+)",operationName:"SearchTimeline"/,
    /operationName:"SearchTimeline",queryId:"([A-Za-z0-9_-]+)"/,
  ];
  const seen = new Set<string>();
  let fetched = 0;
  // The logged-in app may be the classic bundle or the new lazy-loaded one, so
  // this crawls a bounded set of scripts and one level of their chunk imports.
  while (queue.length > 0 && fetched < 24) {
    const url = queue.shift();
    if (url === undefined || seen.has(url)) continue;
    seen.add(url);
    let bundle: string;
    try {
      const script = await fetchImpl(url, { headers: { 'user-agent': DESKTOP_UA } });
      if (!script.ok) continue;
      bundle = await script.text();
    } catch {
      continue;
    }
    fetched += 1;
    for (const pattern of patterns) {
      const match = pattern.exec(bundle);
      const queryId = match?.[1];
      if (queryId === undefined) continue;
      if (cachePath !== undefined) await writeQueryCache(cachePath, queryId, now);
      return queryId;
    }
    for (const match of bundle.matchAll(/["'](\.\/[^"']+?\.js)["']/g)) {
      const spec = match[1];
      if (spec === undefined) continue;
      try {
        queue.push(new URL(spec, url).href);
      } catch {
        continue;
      }
    }
  }
  throw new XSessionError('query-id', 'could not find the SearchTimeline operation id');
}

let lastRequestAt = 0;

async function awaitSlot(intervalMs: number): Promise<void> {
  if (intervalMs <= 0) {
    lastRequestAt = Date.now();
    return;
  }
  const wait = lastRequestAt + intervalMs - Date.now();
  if (wait > 0) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, wait));
  }
  lastRequestAt = Date.now();
}

function sessionHeaders(session: XSession, term: string): Record<string, string> {
  return {
    authorization: `Bearer ${WEB_BEARER}`,
    'x-csrf-token': session.ct0,
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-active-user': 'yes',
    'x-twitter-client-language': 'en',
    cookie: `auth_token=${session.authToken}; ct0=${session.ct0}`,
    'content-type': 'application/json',
    accept: '*/*',
    referer: `${API_BASE}/search?q=${encodeURIComponent(term)}&f=live`,
    'user-agent': DESKTOP_UA,
  };
}

async function pacedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  intervalMs: number,
): Promise<Response> {
  const request = async (): Promise<Response> => {
    await awaitSlot(intervalMs);
    const response = await fetchImpl(url, init);
    lastRequestAt = Date.now();
    return response;
  };
  let response = await request();
  if (response.status === 429) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, RETRY_MS));
    response = await request();
  }
  return response;
}

async function requestPage(options: {
  readonly session: XSession;
  readonly term: string;
  readonly queryId: string;
  readonly fetchImpl: typeof fetch;
  readonly intervalMs: number;
}): Promise<Response> {
  const body = JSON.stringify({
    variables: {
      rawQuery: options.term,
      count: 20,
      querySource: 'typed_query',
      product: 'Latest',
    },
    features: FEATURES,
  });

  return pacedFetch(
    options.fetchImpl,
    `${API_BASE}/i/api/graphql/${options.queryId}/SearchTimeline`,
    {
      method: 'POST',
      headers: sessionHeaders(options.session, options.term),
      body,
    },
    options.intervalMs,
  );
}

/**
 * The REST search the web client used before GraphQL.
 *
 * It needs no operation id, which makes it the fallback when X rotates the
 * GraphQL id and the bundle crawl cannot find the new one. Its payload is the
 * older `statuses` shape.
 */
async function requestLegacyPage(options: {
  readonly session: XSession;
  readonly term: string;
  readonly fetchImpl: typeof fetch;
  readonly intervalMs: number;
}): Promise<Response> {
  const query = new URLSearchParams({
    q: options.term,
    tweet_mode: 'extended',
    count: '20',
    result_type: 'recent',
    tweet_search_mode: 'live',
  });
  return pacedFetch(
    options.fetchImpl,
    `${API_BASE}/i/api/1.1/search/tweets.json?${query.toString()}`,
    { headers: sessionHeaders(options.session, options.term) },
    options.intervalMs,
  );
}

/** Reads the legacy `statuses` array into tape posts. */
export function parseLegacySearch(payload: unknown): TapePost[] {
  const statuses = asRecord(payload)?.['statuses'];
  if (!Array.isArray(statuses)) {
    throw new XSessionError('malformed', 'x legacy search has no statuses array');
  }
  const posts: TapePost[] = [];
  const seen = new Set<string>();
  for (const raw of statuses) {
    const row = asRecord(raw);
    if (row === null) continue;
    const id = str(row['id_str']);
    const createdAt = isoDate(str(row['created_at']));
    const user = asRecord(row['user']);
    const author = str(user?.['screen_name']);
    const authorId = str(user?.['id_str']) ?? author;
    if (id === null || createdAt === null || author === null || authorId === null) continue;
    const body = (str(row['full_text']) ?? str(row['text']) ?? '').replace(/\s+/g, ' ').trim();
    if (body === '' || seen.has(id)) continue;
    seen.add(id);
    posts.push({
      id,
      author,
      authorId,
      text: body,
      createdAt,
      likes: num(row['favorite_count']),
      reposts: num(row['retweet_count']),
      replies: num(row['reply_count']),
      quotes: num(row['quote_count']),
      isRetweet: asRecord(row['retweeted_status']) !== null,
      isPromoted: false,
    });
  }
  return posts;
}

/** Fetches one latest-search page for a term using the signed-in session. */
export async function fetchXSessionPage(options: XSessionOptions): Promise<XSessionPage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now?.() ?? new Date();
  let queryId =
    options.queryId ??
    (options.queryCachePath === undefined
      ? null
      : await readQueryCache(options.queryCachePath, now));
  if (queryId === null) {
    try {
      queryId = await discoverQueryId(fetchImpl, options.session, now, options.queryCachePath);
    } catch {
      queryId = null;
    }
  }

  const intervalMs = options.minIntervalMs ?? X_SESSION_INTERVAL_MS;
  let mode: 'graphql' | 'legacy' = queryId === null ? 'legacy' : 'graphql';
  let response: Response;
  try {
    if (queryId === null) {
      response = await requestLegacyPage({
        session: options.session,
        term: options.term,
        fetchImpl,
        intervalMs,
      });
    } else {
      response = await requestPage({
        session: options.session,
        term: options.term,
        queryId,
        fetchImpl,
        intervalMs,
      });
      // A rotated operation id answers 404; the legacy endpoint still works.
      if (response.status === 404) {
        mode = 'legacy';
        response = await requestLegacyPage({
          session: options.session,
          term: options.term,
          fetchImpl,
          intervalMs,
        });
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new XSessionError('request-failed', `x request failed: ${detail}`);
  }

  if (response.status === 401 || response.status === 403) {
    throw new XSessionError('session-expired', `x session returned HTTP ${response.status}`);
  }
  if (response.status === 429) {
    throw new XSessionError('rate-limited', 'x search is rate limited');
  }
  if (!response.ok) {
    throw new XSessionError('request-failed', `x search returned HTTP ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(await response.text());
  } catch {
    throw new XSessionError('malformed', 'x search response is not JSON');
  }
  const errors = asRecord(payload)?.['errors'];
  if (Array.isArray(errors) && errors.length > 0) {
    const first = asRecord(errors[0]);
    const detail = str(first?.['message']) ?? 'unknown error';
    throw new XSessionError('request-failed', `x search failed: ${detail}`);
  }
  return {
    posts: mode === 'graphql' ? parseSearchPayload(payload) : parseLegacySearch(payload),
    fetchedAt: now,
    queryId: mode === 'graphql' ? queryId : null,
  };
}
