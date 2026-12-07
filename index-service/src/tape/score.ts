/**
 * Deterministic scoring for the live attention tape.
 *
 * The tape is fast and experimental. Its index is a cross-sectional attention
 * reading of the basket, blended with each entity's own recent baseline once
 * that baseline exists. The scorer is pure: the adapters fetch and filter, this
 * module decides, and the result is reproducible for the same samples.
 *
 * The score is bounded and monotone in the robust z-score:
 *
 *   z = blend(temporal z, cross-sectional z)
 *   zEffective = z * sqrt(n / (n + shrinkK))
 *   score = 100 / (1 + exp(-zEffective))
 *
 * The sample-size shrink keeps a five-post burst from scoring like a
 * hundred-post one. The cross-sectional term lets the tape publish a reading
 * before a sixty-minute baseline exists. The temporal term takes over as the
 * history warms.
 */

export type TapeSource = 'x' | 'bluesky' | 'wikipedia';

/** Fixed order, so a tick always lists its sources the same way. */
export const TAPE_SOURCES: readonly TapeSource[] = ['x', 'bluesky', 'wikipedia'];

export type TapeSourceStatus = 'ok' | 'warming' | 'thin' | 'degraded' | 'capped';

export type TapeStatus = 'ok' | 'warming' | 'thin' | 'degraded' | 'divergent' | 'volatile';

/** Which baseline produced the z-score, for the tick's diagnostics. */
export type BaselineBasis = 'blend' | 'temporal' | 'cross' | 'none';

/** One source's reading for one entity in the current window. */
export interface TapeSourceSample {
  readonly source: TapeSource;
  /** Posts or edits actually observed inside the window. */
  readonly rawCount: number;
  /** Observed count after diversity and, when capped, rate extrapolation. */
  readonly effectiveCount: number;
  readonly authors: number;
  readonly spanSec: number;
  readonly capped: boolean;
  /** Null when the source answered; a message when it did not. */
  readonly error: string | null;
  /** Seconds between the fetch and the tick's timestamp. */
  readonly ageSec: number;
}

export interface TapeSourceScore {
  readonly source: TapeSource;
  readonly rawCount: number;
  readonly effectiveCount: number;
  readonly authors: number;
  readonly spanSec: number;
  readonly capped: boolean;
  readonly ageSec: number;
  readonly error: string | null;
  readonly status: TapeSourceStatus;
  readonly basis: BaselineBasis;
  readonly historySamples: number;
  readonly median: number;
  readonly scale: number;
  readonly zCross: number;
  readonly zTemporal: number;
  readonly z: number;
  readonly zEffective: number;
  readonly score: number;
  readonly weight: number;
  readonly appliedWeight: number;
}

export interface TapeScore {
  readonly entityId: string;
  readonly score: number;
  readonly rawScore: number;
  readonly previousScore: number | null;
  readonly delta: number;
  readonly status: TapeStatus;
  readonly sources: readonly TapeSourceScore[];
  readonly divergence: number;
  readonly clamped: boolean;
  readonly effectiveCount: number;
  readonly effectiveAuthors: number;
}

export interface TapeConfig {
  readonly version: string;
  readonly windowSec: number;
  /** Complete five-minute samples needed for a full temporal baseline. */
  readonly baselineSamples: number;
  readonly minBaselineSamples: number;
  readonly weights: Readonly<Record<TapeSource, number>>;
  readonly floors: Readonly<Record<TapeSource, number>>;
  readonly shrinkK: number;
  readonly maxZ: number;
  /** Score spread that counts as sources disagreeing. */
  readonly divergence: number;
  readonly divergencePull: number;
  readonly smoothing: number;
  readonly maxTickMove: number;
  readonly volatileMove: number;
}

export const TAPE_CONFIG: TapeConfig = {
  version: 'tape-v1',
  windowSec: 300,
  baselineSamples: 12,
  minBaselineSamples: 6,
  weights: { x: 0.5, bluesky: 0.3, wikipedia: 0.2 },
  floors: { x: 12, bluesky: 8, wikipedia: 1 },
  shrinkK: 20,
  maxZ: 4,
  divergence: 20,
  divergencePull: 0.5,
  smoothing: 0.3,
  maxTickMove: 10,
  volatileMove: 15,
};

export interface TapeScoreInput {
  readonly entityId: string;
  readonly samples: readonly TapeSourceSample[];
  /** Per-source effective counts from earlier five-minute samples. */
  readonly history?: Readonly<Partial<Record<TapeSource, readonly number[]>>>;
  /** Every entity's effective count for the same source, this window. */
  readonly crossSection?: Readonly<Partial<Record<TapeSource, readonly number[]>>>;
  readonly previousScore: number | null;
  readonly config?: TapeConfig;
}

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle] ?? 0;
  }
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export interface Stats {
  readonly median: number;
  readonly scale: number;
}

/**
 * Median and robust scale for a baseline.
 *
 * The median absolute deviation is scaled by 1.4826 so it estimates the
 * standard deviation under a normal distribution. A constant baseline has a
 * zero deviation, so the fallback is ten percent of the median, floored at one.
 * That keeps a quiet entity from producing an infinite z on its first busy
 * minute.
 */
export function baselineStats(values: readonly number[]): Stats | null {
  const clean = values.filter((value) => Number.isFinite(value) && value >= 0);
  if (clean.length < 3) {
    return null;
  }
  const centre = median(clean);
  const deviation = median(clean.map((value) => Math.abs(value - centre)));
  const robust = 1.4826 * deviation;
  return {
    median: round2(centre),
    scale: round2(robust > 0 ? Math.max(1, robust) : Math.max(1, 0.1 * centre)),
  };
}

function zFor(value: number, baseline: Stats, maxZ: number): number {
  return clamp((value - baseline.median) / baseline.scale, -maxZ, maxZ);
}

function logistic(z: number): number {
  if (z >= 20) return 100;
  if (z <= -20) return 0;
  return 100 / (1 + Math.exp(-z));
}

function sampleFor(samples: readonly TapeSourceSample[], source: TapeSource): TapeSourceSample {
  return (
    samples.find((sample) => sample.source === source) ?? {
      source,
      rawCount: 0,
      effectiveCount: 0,
      authors: 0,
      spanSec: 0,
      capped: false,
      error: 'source missing',
      ageSec: 0,
    }
  );
}

/**
 * Scores one entity against the basket and its own history.
 *
 * A source that is thin or degraded contributes no weight; the remaining
 * sources are renormalised. If no source can speak, the previous score is held
 * rather than publishing a fabricated fifty.
 */
export function scoreTape(input: TapeScoreInput): TapeScore {
  const config = input.config ?? TAPE_CONFIG;
  const scored: TapeSourceScore[] = [];

  for (const source of TAPE_SOURCES) {
    const sample = sampleFor(input.samples, source);
    // The most recent twelve five-minute samples, matching the policy.
    const history = (input.history?.[source] ?? []).slice(-config.baselineSamples);
    const cross = input.crossSection?.[source] ?? [];
    const temporalStats =
      history.length >= config.minBaselineSamples ? baselineStats(history) : null;
    const crossStats = baselineStats(cross);
    const temporalReady = temporalStats !== null;
    const crossReady = crossStats !== null;
    const temporalWeight = Math.min(1, history.length / config.baselineSamples);

    const zTemporal = temporalReady ? zFor(sample.effectiveCount, temporalStats, config.maxZ) : 0;
    const zCross = crossReady ? zFor(sample.effectiveCount, crossStats, config.maxZ) : 0;
    const z =
      temporalReady && crossReady
        ? temporalWeight * zTemporal + (1 - temporalWeight) * zCross
        : temporalReady
          ? zTemporal
          : crossReady
            ? zCross
            : 0;

    const count = Math.max(0, sample.effectiveCount);
    const zEffective = z * Math.sqrt(count / (count + config.shrinkK));
    const score = round2(logistic(zEffective));

    const status: TapeSourceStatus =
      sample.error !== null
        ? 'degraded'
        : count < config.floors[source]
          ? 'thin'
          : !temporalReady
            ? 'warming'
            : sample.capped
              ? 'capped'
              : 'ok';

    const weight = config.weights[source];
    const appliedWeight = status === 'degraded' || status === 'thin' ? 0 : weight;
    const basis: BaselineBasis =
      temporalReady && crossReady
        ? 'blend'
        : temporalReady
          ? 'temporal'
          : crossReady
            ? 'cross'
            : 'none';
    const chosen = temporalStats ?? crossStats;

    scored.push({
      source,
      rawCount: sample.rawCount,
      effectiveCount: sample.effectiveCount,
      authors: sample.authors,
      spanSec: sample.spanSec,
      capped: sample.capped,
      ageSec: sample.ageSec,
      error: sample.error,
      status,
      basis,
      historySamples: history.length,
      median: chosen?.median ?? 0,
      scale: chosen?.scale ?? 1,
      zCross: round2(zCross),
      zTemporal: round2(zTemporal),
      z: round2(z),
      zEffective: round2(zEffective),
      score,
      weight,
      appliedWeight,
    });
  }

  const usable = scored.filter((source) => source.appliedWeight > 0);
  const degraded = scored.some((source) => source.status === 'degraded');
  const allThin = usable.length === 0 && !degraded;
  const weightSum = usable.reduce((total, source) => total + source.appliedWeight, 0);
  const previous = input.previousScore;

  let rawScore =
    weightSum > 0
      ? usable.reduce((total, source) => total + source.score * source.appliedWeight, 0) / weightSum
      : (previous ?? 50);

  const divergence =
    usable.length >= 2
      ? Math.max(...usable.map((source) => source.score)) -
        Math.min(...usable.map((source) => source.score))
      : 0;
  const divergent = divergence > config.divergence;
  if (divergent) {
    rawScore = 50 + (rawScore - 50) * (1 - config.divergencePull);
  }

  const smoothed = previous === null ? rawScore : previous + config.smoothing * (rawScore - previous);
  const smoothedDelta = previous === null ? 0 : smoothed - previous;
  const clamped = Math.abs(smoothedDelta) > config.maxTickMove;
  const adjusted =
    clamped && previous !== null
      ? previous + Math.sign(smoothedDelta) * config.maxTickMove
      : smoothed;
  const volatile = previous !== null && Math.abs(rawScore - previous) > config.volatileMove;
  const score = round2(clamp(adjusted, 0, 100));

  const status: TapeStatus = degraded
    ? 'degraded'
    : allThin
      ? 'thin'
      : divergent
        ? 'divergent'
        : volatile
          ? 'volatile'
          : scored.some((source) => source.status === 'warming')
            ? 'warming'
            : 'ok';

  return {
    entityId: input.entityId,
    score,
    rawScore: round2(rawScore),
    previousScore: previous,
    delta: round2(previous === null ? 0 : score - previous),
    status,
    sources: scored,
    divergence: round2(divergence),
    clamped,
    effectiveCount: round2(scored.reduce((total, source) => total + source.effectiveCount, 0)),
    effectiveAuthors: scored.reduce((total, source) => total + source.authors, 0),
  };
}
