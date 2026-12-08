/**
 * The slow social tilt from Monid's free Reddit search.
 *
 * Social search is billed per call and rate limited, so this is not a fourth
 * five-minute source. It samples each perp-only entity once every three hours,
 * keeps its own history, and speaks only after three samples. A missing key
 * disables the tilt instead of failing the tape. The count can move the mark
 * only inside the normal tilt band, alongside news, trends and the tape score.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PERP_ENTITIES } from '../config/entities.ts';

export const MONID_API_KEY_ENV = 'MONID_API_KEY';
export const MONID_PROVIDER_ENV = 'MONID_PROVIDER';
export const MONID_ENDPOINT_ENV = 'MONID_ENDPOINT';

/** One sample per three hours, which is 8 per entity per day. */
export const SOCIAL_REFRESH_HOURS = 3;

/** A failed call waits an hour before spending the quota again. */
export const SOCIAL_RETRY_HOURS = 1;

/** Readings needed before the tilt speaks. */
export const SOCIAL_MIN_SAMPLES = 3;

/** The trailing window used as the baseline. One day of samples. */
export const SOCIAL_BASELINE_SAMPLES = 8;

/** Below this a count is noise, so the source stays quiet. */
export const SOCIAL_MIN_COUNT = 3;

const MONID_URL = 'https://api.monid.ai/v1/run';
const DEFAULT_PROVIDER = 'sft';
const DEFAULT_ENDPOINT = '/free/reddit/search';
/** The free endpoint rejects a limit above ten. */
const MAX_ITEMS = 10;
const KEEP_PER_ENTITY = 48;
/** One call every two seconds, so a cold start cannot stall a tape cycle. */
const MIN_FETCH_SPACING_MS = 2_000;

export type SocialStatus = 'ok' | 'thin' | 'warming' | 'degraded' | 'disabled';

export interface SocialReading {
  readonly count: number;
  readonly baseline: number;
  readonly ratio: number | null;
  readonly tilt: number | null;
  readonly status: SocialStatus;
  readonly fetchedAt: string | null;
  readonly ageHours: number;
  readonly points: number;
  readonly error: string | null;
}

interface SocialRow {
  readonly entityId: string;
  readonly at: string;
  readonly count: number;
  readonly status: 'ok' | 'thin';
  readonly error: null;
}

const SOCIAL_IDS = new Set(PERP_ENTITIES.map((entity) => entity.id));

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Counts the rows in the shapes Monid returns, without trusting one field name. */
function itemCount(output: unknown): number {
  if (Array.isArray(output)) return output.length;
  if (output === null || typeof output !== 'object') return 0;
  const record = output as Record<string, unknown>;
  for (const key of ['posts', 'items', 'results', 'videos', 'data']) {
    const value = record[key];
    if (Array.isArray(value)) return value.length;
  }
  return 0;
}

function parseRow(line: string): SocialRow | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const fields = parsed as Record<string, unknown>;
  if (
    typeof fields['entityId'] !== 'string' ||
    typeof fields['at'] !== 'string' ||
    typeof fields['count'] !== 'number' ||
    !Number.isFinite(fields['count'])
  ) {
    return null;
  }
  return {
    entityId: fields['entityId'],
    at: fields['at'],
    count: fields['count'],
    status: fields['status'] === 'thin' ? 'thin' : 'ok',
    error: null,
  };
}

export class SocialTape {
  private readonly path: string;
  private readonly apiKey: string;
  private readonly provider: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly rows = new Map<string, SocialRow[]>();
  private readonly attempts = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  private readonly inFlight = new Set<string>();
  private lastFetchAt = 0;
  private persistWarned = false;

  private constructor(
    path: string,
    apiKey: string,
    provider: string,
    endpoint: string,
    fetchImpl: typeof fetch,
  ) {
    this.path = path;
    this.apiKey = apiKey;
    this.provider = provider;
    this.endpoint = endpoint;
    this.fetchImpl = fetchImpl;
  }

  /** Loads prior samples so a restart keeps its baseline. */
  static async open(input: {
    readonly path: string;
    readonly apiKey: string;
    readonly provider?: string;
    readonly endpoint?: string;
    readonly fetchImpl?: typeof fetch;
  }): Promise<SocialTape> {
    const tape = new SocialTape(
      input.path,
      input.apiKey,
      input.provider ?? DEFAULT_PROVIDER,
      input.endpoint ?? DEFAULT_ENDPOINT,
      input.fetchImpl ?? fetch,
    );
    try {
      const text = await readFile(input.path, 'utf8');
      for (const line of text.split('\n')) {
        const row = parseRow(line);
        if (row === null) continue;
        const rows = tape.rows.get(row.entityId) ?? [];
        rows.push(row);
        if (rows.length > KEEP_PER_ENTITY) rows.splice(0, rows.length - KEEP_PER_ENTITY);
        tape.rows.set(row.entityId, rows);
      }
    } catch {
      // A missing cache is a cold start, not an error.
    }
    return tape;
  }

  async read(
    entityId: string,
    label: string,
    at: Date,
    options?: { readonly wait?: boolean },
  ): Promise<SocialReading | null> {
    if (!SOCIAL_IDS.has(entityId)) return null;
    const wait = options?.wait ?? true;
    const rows = this.rows.get(entityId) ?? [];
    // Register it before any fetch so `refresh` pushes into this same array.
    this.rows.set(entityId, rows);
    const last = rows.at(-1);
    const lastAt = last === undefined ? null : Date.parse(last.at);
    const lastAttempt = this.attempts.get(entityId) ?? 0;
    const due =
      lastAt === null ||
      !Number.isFinite(lastAt) ||
      at.getTime() - lastAt >= SOCIAL_REFRESH_HOURS * 3_600_000;
    const retryDue = at.getTime() - lastAttempt >= SOCIAL_RETRY_HOURS * 3_600_000;
    const spaced = at.getTime() - this.lastFetchAt >= MIN_FETCH_SPACING_MS;
    if (due && retryDue && spaced) {
      this.lastFetchAt = at.getTime();
      this.attempts.set(entityId, at.getTime());
      // The tape asks without waiting: the free endpoint can take a minute, and
      // a price tick must not sit behind a social call. `prefetch` does the work
      // in the background and the next cycle reads whatever landed.
      if (wait) {
        await this.refresh(entityId, label, at);
      } else {
        void this.refresh(entityId, label, at);
      }
    }

    const latest = rows.at(-1);
    const error = this.errors.get(entityId) ?? null;
    if (latest === undefined) {
      return {
        count: 0,
        baseline: 0,
        ratio: null,
        tilt: null,
        status: error === null ? 'warming' : 'degraded',
        fetchedAt: null,
        ageHours: 0,
        points: 0,
        error,
      };
    }

    const history = rows
      .slice(0, -1)
      .slice(-SOCIAL_BASELINE_SAMPLES)
      .map((row) => row.count);
    const baseline = median(history);
    const ratio = baseline > 0 ? latest.count / baseline : null;
    const tilt =
      latest.status === 'ok' && history.length >= SOCIAL_MIN_SAMPLES && baseline >= 1
        ? round2(clamp((latest.count - baseline) / Math.max(baseline, 1), -1, 1))
        : null;
    const status: SocialStatus =
      error !== null
        ? 'degraded'
        : history.length < SOCIAL_MIN_SAMPLES
          ? 'warming'
          : latest.status;
    return {
      count: latest.count,
      baseline: round2(baseline),
      ratio: ratio === null ? null : round2(ratio),
      tilt,
      status,
      fetchedAt: latest.at,
      ageHours: round2(Math.max(0, (at.getTime() - Date.parse(latest.at)) / 3_600_000)),
      points: rows.length,
      error,
    };
  }

  /**
   * Warms the cache without blocking a tick.
   *
   * The free Monid endpoint answers around eighteen seconds at the median and
   * a minute at p95. A cold tape cycle cannot pay that twenty-five times, so the
   * fetches are spaced in the background and the tick shows `warming` until the
   * first samples land.
   */
  prefetch(items: readonly { readonly id: string; readonly label: string }[], at: Date): void {
    void (async () => {
      for (const item of items) {
        if (!SOCIAL_IDS.has(item.id)) continue;
        const rows = this.rows.get(item.id) ?? [];
        const last = rows.at(-1);
        const lastAt = last === undefined ? null : Date.parse(last.at);
        const due =
          lastAt === null ||
          !Number.isFinite(lastAt) ||
          at.getTime() - lastAt >= SOCIAL_REFRESH_HOURS * 3_600_000;
        const retryDue =
          at.getTime() - (this.attempts.get(item.id) ?? 0) >= SOCIAL_RETRY_HOURS * 3_600_000;
        if (!due || !retryDue) continue;
        while (Date.now() - this.lastFetchAt < MIN_FETCH_SPACING_MS) {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
        }
        const now = new Date();
        this.lastFetchAt = now.getTime();
        this.attempts.set(item.id, now.getTime());
        await this.refresh(item.id, item.label, now);
      }
    })();
  }

  private async refresh(entityId: string, label: string, at: Date): Promise<void> {
    if (this.inFlight.has(entityId)) return;
    this.inFlight.add(entityId);
    try {
      const count = await this.fetchCount(label);
      const row: SocialRow = {
        entityId,
        at: at.toISOString(),
        count,
        status: count >= SOCIAL_MIN_COUNT ? 'ok' : 'thin',
        error: null,
      };
      const rows = this.rows.get(entityId) ?? [];
      rows.push(row);
      if (rows.length > KEEP_PER_ENTITY) rows.splice(0, rows.length - KEEP_PER_ENTITY);
      this.rows.set(entityId, rows);
      this.errors.delete(entityId);
      await this.persist(row);
    } catch (error) {
      this.errors.set(entityId, message(error));
    } finally {
      this.inFlight.delete(entityId);
    }
  }

  private async fetchCount(label: string): Promise<number> {
    const response = await this.fetchImpl(MONID_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        provider: this.provider,
        endpoint: this.endpoint,
        input: { query: label, limit: MAX_ITEMS },
      }),
      // p95 on the free endpoint is about a minute, so 15s cancelled most calls.
      signal: AbortSignal.timeout(75_000),
    });
    if (!response.ok) {
      throw new Error(`monid HTTP ${response.status}`);
    }
    const body = (await response.json()) as unknown;
    if (body !== null && typeof body === 'object') {
      const status = (body as Record<string, unknown>)['status'];
      if (status === 'READY' || status === 'FAILED' || status === 'BLOCKED') {
        throw new Error(`monid run ${String(status).toLowerCase()}`);
      }
    }
    const output =
      body !== null &&
      typeof body === 'object' &&
      'output' in body
        ? (body as Record<string, unknown>)['output']
        : body;
    return itemCount(output);
  }

  private async persist(row: SocialRow): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, `${JSON.stringify(row)}\n`, 'utf8');
    } catch (error) {
      if (!this.persistWarned) {
        this.persistWarned = true;
        console.error(`social cache write failed: ${message(error)}`);
      }
    }
  }
}
