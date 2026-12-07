/**
 * The news tape: one article count per entity per clock hour, and the baseline
 * that turns it into a tilt.
 *
 * The count is stored rather than recomputed. Google's window operator is
 * relative to the request, so asking twice inside one hour returns slightly
 * different numbers for the same "hour", and a price that moves because the
 * same question was asked again is not measuring anything. One reading per
 * clock hour, fixed once taken, keeps the tick stable and makes the history
 * auditable: every stored row names its hour, its count and its fetch time.
 *
 * The file survives restarts on purpose. The first version of the tape kept its
 * baseline in memory and reset the mark to neutral every time the watcher
 * restarted, which is the kind of bug that looks like market movement.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fetchNewsCount } from '../adapters/google-news.ts';
import { baselineStats } from './score.ts';

/** Readings needed before the news tilt speaks. Six hours of history. */
export const NEWS_MIN_SAMPLES = 6;

/** How far back the baseline looks. One day of hourly readings. */
export const NEWS_BASELINE_SAMPLES = 24;

/** Below this a one unit change is noise, so the source stays quiet. */
export const NEWS_MIN_COUNT = 3;

const RETRY_MS = 5 * 60 * 1_000;
const KEEP_PER_ENTITY = 48;
const MAX_Z = 4;

export interface NewsBucket {
  readonly entityId: string;
  /** UTC hour the reading was taken in, ISO truncated to the hour. */
  readonly hour: string;
  readonly count: number;
  /** True when the feed hit its 100 item cap, so the count is a lower bound. */
  readonly capped: boolean;
  readonly fetchedAt: string;
}

export interface NewsReading {
  readonly count: number;
  readonly baseline: number;
  readonly scale: number;
  readonly z: number;
  /** Null when the reading is warming, thin or failed. */
  readonly tilt: number | null;
  readonly status: 'ok' | 'thin' | 'warming' | 'degraded';
  readonly hour: string;
  readonly samples: number;
  readonly capped: boolean;
  readonly ageMinutes: number;
  readonly error: string | null;
}

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The UTC hour a reading belongs to. */
export function hourKey(now: Date): string {
  return new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000).toISOString();
}

function parseBucket(line: string): NewsBucket | null {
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
    typeof fields['hour'] !== 'string' ||
    typeof fields['count'] !== 'number' ||
    !Number.isFinite(fields['count'])
  ) {
    return null;
  }
  return {
    entityId: fields['entityId'],
    hour: fields['hour'],
    count: fields['count'],
    capped: fields['capped'] === true,
    fetchedAt: typeof fields['fetchedAt'] === 'string' ? fields['fetchedAt'] : fields['hour'],
  };
}

export class NewsTape {
  private readonly path: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly buckets = new Map<string, NewsBucket[]>();
  private readonly attempts = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  private persistWarned = false;

  private constructor(path: string, fetchImpl: typeof fetch | undefined) {
    this.path = path;
    this.fetchImpl = fetchImpl;
  }

  /** Loads prior buckets so a restart keeps its baseline. */
  static async open(path: string, fetchImpl?: typeof fetch): Promise<NewsTape> {
    const tape = new NewsTape(path, fetchImpl);
    try {
      const text = await readFile(path, 'utf8');
      for (const line of text.split('\n')) {
        const bucket = parseBucket(line);
        if (bucket === null) continue;
        const bucketList = tape.buckets.get(bucket.entityId) ?? [];
        bucketList.push(bucket);
        tape.buckets.set(bucket.entityId, bucketList);
      }
      for (const [entityId, bucketList] of tape.buckets) {
        bucketList.sort((a, b) => a.hour.localeCompare(b.hour));
        tape.buckets.set(entityId, bucketList.slice(-KEEP_PER_ENTITY));
      }
    } catch {
      // No file yet is the normal first run, not a failure.
    }
    return tape;
  }

  /** The reading for this hour, fetching at most once per hour per entity. */
  async read(entityId: string, term: string, now: Date): Promise<NewsReading> {
    const hour = hourKey(now);
    const buckets = this.buckets.get(entityId) ?? [];
    const current = buckets.find((bucket) => bucket.hour === hour);
    if (current !== undefined) return this.verdict(current, buckets, now);

    const lastAttempt = this.attempts.get(entityId) ?? 0;
    if (now.getTime() - lastAttempt < RETRY_MS) {
      return this.degraded(hour, this.errors.get(entityId) ?? 'waiting to retry');
    }
    this.attempts.set(entityId, now.getTime());
    try {
      const page = await fetchNewsCount({
        term,
        now,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
      const bucket: NewsBucket = {
        entityId,
        hour,
        count: page.count,
        capped: page.capped,
        fetchedAt: page.fetchedAt.toISOString(),
      };
      const next = [...buckets, bucket].sort((a, b) => a.hour.localeCompare(b.hour));
      this.buckets.set(entityId, next.slice(-KEEP_PER_ENTITY));
      this.errors.delete(entityId);
      await this.persist(bucket);
      return this.verdict(bucket, next, now);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.errors.set(entityId, message);
      return this.degraded(hour, message);
    }
  }

  private verdict(bucket: NewsBucket, buckets: readonly NewsBucket[], now: Date): NewsReading {
    const history = buckets
      .filter((entry) => entry.hour !== bucket.hour)
      .slice(-NEWS_BASELINE_SAMPLES)
      .map((entry) => entry.count);
    const stats = history.length >= NEWS_MIN_SAMPLES ? baselineStats(history) : null;
    const base = {
      count: bucket.count,
      hour: bucket.hour,
      samples: history.length,
      capped: bucket.capped,
      ageMinutes: round2((now.getTime() - Date.parse(bucket.fetchedAt)) / 60_000),
      error: null,
    };
    if (stats === null) {
      return { ...base, baseline: 0, scale: 1, z: 0, tilt: null, status: 'warming' };
    }
    if (bucket.count < NEWS_MIN_COUNT) {
      return {
        ...base,
        baseline: stats.median,
        scale: stats.scale,
        z: 0,
        tilt: null,
        status: 'thin',
      };
    }
    const z = round2(clamp((bucket.count - stats.median) / stats.scale, -MAX_Z, MAX_Z));
    return {
      ...base,
      baseline: stats.median,
      scale: stats.scale,
      z,
      tilt: round2(Math.tanh(z / 2)),
      status: 'ok',
    };
  }

  private degraded(hour: string, error: string): NewsReading {
    return {
      count: 0,
      baseline: 0,
      scale: 1,
      z: 0,
      tilt: null,
      status: 'degraded',
      hour,
      samples: 0,
      capped: false,
      ageMinutes: 0,
      error,
    };
  }

  private async persist(bucket: NewsBucket): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, `${JSON.stringify(bucket)}\n`, 'utf8');
    } catch (error) {
      // The in-memory baseline still works, so a read-only data directory must
      // not fail the tick. Say it once instead of every hour.
      if (!this.persistWarned) {
        this.persistWarned = true;
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`warning: news buckets are not being persisted: ${detail}`);
      }
    }
  }
}
