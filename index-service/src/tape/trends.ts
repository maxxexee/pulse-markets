/**
 * The trends tape: one week of Google search interest per entity, refreshed
 * once a day and turned into a slow tilt.
 *
 * Two things separate this from the news tape. The series is normalized to its
 * own peak, so it compares an entity with itself rather than with the basket,
 * and it is bought, so each refresh costs one search of a small monthly quota.
 * The refresh interval is therefore a budget decision, not a freshness one:
 * seven entities a day is about two hundred searches a month, inside the free
 * plan, and asking more often would not tell a different story because the
 * series only has a week of hourly points.
 *
 * A failed refresh keeps the previous reading and says so. It does not try
 * again until the retry window passes, because a wrong key or an exhausted
 * quota answers the same way every time and each attempt is billed.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fetchTrendSeries, TRENDS_MIN_POINTS, type TrendPoint } from '../adapters/serp-trends.ts';

/** Hours between paid refreshes for one entity. Env-tunable, minimum six. */
export const TRENDS_REFRESH_HOURS = 24;

/** After a failure, wait this long before spending a search again. */
export const TRENDS_RETRY_MS = 3_600_000;

/** The trailing window compared against the rest of the week. */
const RECENT_POINTS = 24;

/** Below this the baseline is noise, and a ratio against it says nothing. */
const MIN_BASELINE = 0.5;

/** log(ratio) is clamped before the curve so a quiet week cannot saturate it. */
const MAX_LOG_RATIO = 3;

export type TrendStatus = 'ok' | 'stale' | 'warming' | 'thin' | 'degraded' | 'disabled';

interface TrendRecord {
  readonly entityId: string;
  readonly term: string;
  readonly fetchedAt: string;
  readonly recent: number;
  readonly baseline: number;
  readonly ratio: number | null;
  readonly tilt: number | null;
  readonly status: Exclude<TrendStatus, 'degraded' | 'disabled'>;
  readonly points: number;
}

export interface TrendReading {
  /** Mean relative interest over the last day of the series. */
  readonly recent: number;
  /** Mean relative interest over the rest of the week. */
  readonly baseline: number;
  readonly ratio: number | null;
  readonly tilt: number | null;
  readonly status: TrendStatus;
  readonly fetchedAt: string | null;
  readonly ageHours: number;
  readonly points: number;
  readonly error: string | null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

/**
 * The tilt in [-1, 1] from a weekly series, or null when the source is quiet.
 *
 * The comparison is the last day against the five before it. A term whose
 * baseline is under half a point of relative interest never clears the floor,
 * which drops low-volume names to `thin` instead of reading noise as movement.
 */
export function trendTilt(points: readonly TrendPoint[]): {
  readonly recent: number;
  readonly baseline: number;
  readonly ratio: number | null;
  readonly tilt: number | null;
  readonly status: 'ok' | 'warming' | 'thin';
} {
  if (points.length < TRENDS_MIN_POINTS) {
    return { recent: 0, baseline: 0, ratio: null, tilt: null, status: 'warming' };
  }
  const recentPoints = points.slice(-RECENT_POINTS).map((point) => point.value);
  const basePoints = points.slice(0, -RECENT_POINTS).map((point) => point.value);
  const recent = round2(mean(recentPoints));
  const baseline = round2(mean(basePoints));
  if (baseline < MIN_BASELINE) {
    return { recent, baseline, ratio: null, tilt: null, status: 'thin' };
  }
  const ratio = round2(recent / baseline);
  const logged = Math.min(MAX_LOG_RATIO, Math.max(-MAX_LOG_RATIO, Math.log(recent / baseline)));
  return {
    recent,
    baseline,
    ratio,
    tilt: round2(Math.tanh(logged * 2)),
    status: 'ok',
  };
}

function parseRecord(line: string): TrendRecord | null {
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
    typeof fields['fetchedAt'] !== 'string' ||
    typeof fields['recent'] !== 'number' ||
    typeof fields['baseline'] !== 'number'
  ) {
    return null;
  }
  return {
    entityId: fields['entityId'],
    term: typeof fields['term'] === 'string' ? fields['term'] : '',
    fetchedAt: fields['fetchedAt'],
    recent: fields['recent'],
    baseline: fields['baseline'],
    ratio: typeof fields['ratio'] === 'number' ? fields['ratio'] : null,
    tilt: typeof fields['tilt'] === 'number' ? fields['tilt'] : null,
    status: fields['status'] === 'warming' || fields['status'] === 'thin' ? fields['status'] : 'ok',
    points: typeof fields['points'] === 'number' ? fields['points'] : 0,
  };
}

export class TrendsTape {
  private readonly path: string;
  private readonly apiKey: string;
  private readonly refreshHours: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly records = new Map<string, TrendRecord>();
  private readonly attempts = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  private persistWarned = false;

  private constructor(input: {
    readonly path: string;
    readonly apiKey: string;
    readonly refreshHours: number;
    readonly fetchImpl: typeof fetch | undefined;
  }) {
    this.path = input.path;
    this.apiKey = input.apiKey;
    this.refreshHours = input.refreshHours;
    this.fetchImpl = input.fetchImpl;
  }

  /** Loads the last record per entity so a restart does not spend a search. */
  static async open(input: {
    readonly path: string;
    readonly apiKey: string;
    readonly fetchImpl?: typeof fetch;
    readonly refreshHours?: number;
  }): Promise<TrendsTape> {
    const requested = input.refreshHours ?? TRENDS_REFRESH_HOURS;
    const tape = new TrendsTape({
      path: input.path,
      apiKey: input.apiKey.trim(),
      refreshHours: Number.isFinite(requested) && requested >= 6 ? requested : TRENDS_REFRESH_HOURS,
      fetchImpl: input.fetchImpl,
    });
    try {
      const text = await readFile(input.path, 'utf8');
      for (const line of text.split('\n')) {
        const record = parseRecord(line);
        if (record === null) continue;
        const previous = tape.records.get(record.entityId);
        if (previous === undefined || previous.fetchedAt < record.fetchedAt) {
          tape.records.set(record.entityId, record);
        }
      }
    } catch {
      // No file yet is the normal first run, not a failure.
    }
    return tape;
  }

  /** The current reading, refreshing the series when its budget allows. */
  async read(entityId: string, term: string, now: Date): Promise<TrendReading> {
    if (this.apiKey === '') {
      return this.empty('disabled', 'the trends key is not set');
    }
    const record = this.records.get(entityId);
    const ageHours = record === undefined ? Number.POSITIVE_INFINITY : this.ageHours(record, now);
    if (record !== undefined && ageHours < this.refreshHours) {
      return this.fromRecord(record, 'ok', ageHours, null);
    }

    const lastAttempt = this.attempts.get(entityId) ?? 0;
    if (now.getTime() - lastAttempt < TRENDS_RETRY_MS) {
      const error = this.errors.get(entityId) ?? 'waiting to retry';
      return record === undefined
        ? this.empty('degraded', error)
        : this.fromRecord(record, 'degraded', ageHours, error);
    }
    this.attempts.set(entityId, now.getTime());
    try {
      const series = await fetchTrendSeries({
        term,
        apiKey: this.apiKey,
        now,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
      const verdict = trendTilt(series.points);
      const next: TrendRecord = {
        entityId,
        term,
        fetchedAt: series.fetchedAt.toISOString(),
        recent: verdict.recent,
        baseline: verdict.baseline,
        ratio: verdict.ratio,
        tilt: verdict.tilt,
        status: verdict.status,
        points: series.points.length,
      };
      this.records.set(entityId, next);
      this.errors.delete(entityId);
      await this.persist(next);
      // The verdict's own status, so a short or quiet series reads warming or
      // thin in the tick instead of claiming to be a live reading.
      return this.fromRecord(next, next.status, 0, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.errors.set(entityId, message);
      if (record === undefined) return this.empty('degraded', message);
      // The series is a week long, so a day-old reading is still describing
      // this week. It is labelled stale instead of being thrown away.
      return this.fromRecord(record, 'stale', ageHours, message);
    }
  }

  private ageHours(record: TrendRecord, now: Date): number {
    return round2((now.getTime() - Date.parse(record.fetchedAt)) / 3_600_000);
  }

  private fromRecord(
    record: TrendRecord,
    status: TrendStatus,
    ageHours: number,
    error: string | null,
  ): TrendReading {
    return {
      recent: record.recent,
      baseline: record.baseline,
      ratio: record.ratio,
      tilt: record.tilt,
      status,
      fetchedAt: record.fetchedAt,
      ageHours,
      points: record.points,
      error,
    };
  }

  private empty(status: TrendStatus, error: string): TrendReading {
    return {
      recent: 0,
      baseline: 0,
      ratio: null,
      tilt: null,
      status,
      fetchedAt: null,
      ageHours: 0,
      points: 0,
      error,
    };
  }

  private async persist(record: TrendRecord): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (error) {
      if (!this.persistWarned) {
        this.persistWarned = true;
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`warning: trends readings are not being persisted: ${detail}`);
      }
    }
  }
}
