/**
 * Google Trends interest over time, through SerpApi.
 *
 * This is the slow corroborating source. Google Trends has no public API and
 * its own `explore` endpoint answered HTTP 429 on the first request from this
 * host, so the series is bought from a vendor that maintains the session and
 * returns JSON. The series is normalized to the peak of its window, so it can
 * only ever say "louder or quieter than the rest of this week", never "this
 * many people". That is why it feeds a bounded tilt and not the price.
 *
 * The key travels in the query string, so nothing here puts the request URL in
 * an error message or a return value: those strings end up inside signed ticks
 * and logs. Failures name the status only.
 *
 * Calls cost money (250 searches a month on the free plan), so there is no
 * retry loop here. The tape above decides when the quota is worth spending.
 */

const ENDPOINT = 'https://serpapi.com/search.json';

/** The vendor's standard key name. Without it the trends tilt is off. */
export const TRENDS_KEY_ENV = 'SERPAPI_KEY';

/** A week of hourly points. Longer windows come back daily. */
export const TRENDS_WINDOW = 'now 7-d';

/** How many hourly points the parser needs before the series means anything. */
export const TRENDS_MIN_POINTS = 48;

export class TrendsError extends Error {
  readonly kind: 'request-failed' | 'malformed' | 'no-key';

  constructor(kind: TrendsError['kind'], message: string) {
    super(message);
    this.name = 'TrendsError';
    this.kind = kind;
  }
}

export interface TrendPoint {
  /** Start of the point's interval, ISO. */
  readonly at: string;
  /** Relative interest, 0 to 100, normalized to the peak of the window. */
  readonly value: number;
}

export interface TrendSeries {
  readonly term: string;
  readonly points: readonly TrendPoint[];
  readonly fetchedAt: Date;
}

/** Reads the timeline out of a SerpApi response. Pure, so it is testable. */
export function parseTrendSeries(body: string): readonly TrendPoint[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new TrendsError('malformed', 'trends response is not JSON');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new TrendsError('malformed', 'trends response is not an object');
  }
  const fields = parsed as Record<string, unknown>;
  if (typeof fields['error'] === 'string') {
    // The vendor's message is useful and carries no key.
    throw new TrendsError('request-failed', `trends rejected: ${fields['error'].slice(0, 160)}`);
  }
  const block = fields['interest_over_time'];
  const timeline =
    block !== null && typeof block === 'object'
      ? (block as Record<string, unknown>)['timeline_data']
      : undefined;
  if (!Array.isArray(timeline)) {
    throw new TrendsError('malformed', 'trends response has no timeline');
  }
  const points: TrendPoint[] = [];
  for (const entry of timeline) {
    if (entry === null || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    // The vendor sends the epoch seconds as a string, so accepting only numbers
    // silently produced an empty series on the first live call.
    const timestamp = Number(row['timestamp']);
    if (!Number.isFinite(timestamp)) continue;
    // The newest hourly bucket is still filling. Averaging it in would make the
    // last day look quieter than it is.
    if (row['partial_data'] === true) continue;
    const values = row['values'];
    const first = Array.isArray(values) ? values[0] : undefined;
    if (first === null || typeof first !== 'object') continue;
    const value = Number(
      (first as Record<string, unknown>)['extracted_value'] ??
        (first as Record<string, unknown>)['value'],
    );
    if (!Number.isFinite(value) || value < 0) continue;
    points.push({ at: new Date(timestamp * 1_000).toISOString(), value });
  }
  points.sort((a, b) => a.at.localeCompare(b.at));
  return points;
}

/**
 * One week of hourly interest for a term.
 *
 * A term with no volume still answers 200 with a timeline of zeros, which is a
 * real reading rather than a failure. Only a transport error, a non-200 status
 * or a body without a timeline raises.
 */
export async function fetchTrendSeries(options: {
  readonly term: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: Date;
  readonly window?: string;
}): Promise<TrendSeries> {
  const term = options.term.trim();
  if (term === '') throw new TrendsError('malformed', 'trends term is empty');
  const apiKey = options.apiKey.trim();
  if (apiKey === '') throw new TrendsError('no-key', `the ${TRENDS_KEY_ENV} key is not set`);

  const url = new URL(ENDPOINT);
  url.searchParams.set('engine', 'google_trends');
  url.searchParams.set('q', term);
  url.searchParams.set('date', options.window ?? TRENDS_WINDOW);
  url.searchParams.set('data_type', 'TIMESERIES');
  url.searchParams.set('api_key', apiKey);

  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TrendsError('request-failed', `trends request failed: ${detail}`);
  }
  if (!response.ok) {
    throw new TrendsError('request-failed', `trends request failed with HTTP ${response.status}`);
  }
  const points = parseTrendSeries(await response.text());
  return { term, points, fetchedAt: options.now ?? new Date() };
}
