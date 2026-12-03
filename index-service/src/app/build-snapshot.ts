import type { EntityDefinition } from '../config/entities.ts';
import {
  SIGNALS,
  type SeriesFetch,
  type SignalDefinition,
} from '../config/signals.ts';
import { mapWithConcurrency } from '@pulse/index-core/concurrency.ts';
import { summarizeCoverage } from '@pulse/index-core/coverage.ts';
import { addDays } from '@pulse/index-core/dates.ts';
import {
  definitionDigest,
  type IndexDefinition,
  type PublishedSignal,
} from '@pulse/index-core/index-definition.ts';
import { MOMENTUM_WINDOW_DAYS, momentumFrom, type Momentum } from '@pulse/index-core/momentum.ts';
import {
  round2,
  scoreAgainstAnchor,
  type EntityScore,
  type IndexAggregate,
} from '@pulse/index-core/scoring.ts';
import {
  SNAPSHOT_SCHEMA,
  type IndexSnapshot,
  type SignalSeries,
  type SourceRecord,
} from '@pulse/index-core/snapshot.ts';
import { weightedScore } from '@pulse/index-core/weights.ts';

export interface BuildSnapshotInput {
  readonly entities: readonly EntityDefinition[];
  /** Published definition to compute against. Its anchors and weights are the terms. */
  readonly definition: IndexDefinition;
  /** UTC day the index describes; must be a complete day. */
  readonly targetDay: string;
  readonly now: Date;
  /** Signal set to fetch. Defaults to the published set. */
  readonly signals?: readonly SignalDefinition[];
  /** Entity-series fetches allowed in flight at once. Defaults to 2. */
  readonly concurrency?: number;
  /**
   * Earlier published snapshots, consulted only to measure momentum.
   *
   * Momentum is the change in a published number, so recomputing it from raw
   * sources would make it a different metric. History is optional: an epoch
   * without a reference snapshot publishes null momentum rather than a guess.
   */
  readonly history?: readonly IndexSnapshot[];
}

/**
 * A source has not published the target day yet.
 *
 * Wikimedia finishes a day's pageviews some hours after midnight UTC, so a run
 * that starts earlier asks for a day that does not exist yet. That is not a
 * broken source: it is a day the next run publishes, and it must not fail a
 * deployment that has a signed epoch to keep serving.
 */
export class SourceDayPending extends Error {
  readonly epochDay: string;
  readonly sources: readonly string[];

  constructor(epochDay: string, sources: readonly string[]) {
    super(`${epochDay} is not published yet by ${sources.join(', ')}`);
    this.name = 'SourceDayPending';
    this.epochDay = epochDay;
    this.sources = sources;
  }
}

/** Sources that say they have not published the day, in published order. */
async function pendingSources(
  day: string,
  signals: readonly SignalDefinition[],
): Promise<readonly string[]> {
  const pending: string[] = [];
  for (const signal of signals) {
    if (signal.isDayPublished === undefined) {
      continue;
    }
    if (!(await signal.isDayPublished(day))) {
      pending.push(signal.id);
    }
  }
  return pending;
}

/** Runtime signal definitions keyed by the ids the published definition names. */
function indexSignals(signals: readonly SignalDefinition[]): Map<string, SignalDefinition> {
  return new Map(signals.map((signal) => [signal.id, signal]));
}

/** Runtime entity definitions keyed by the ids the published definition names. */
function indexEntities(entities: readonly EntityDefinition[]): Map<string, EntityDefinition> {
  return new Map(entities.map((entity) => [entity.id, entity]));
}

/**
 * Fetches every constituent-series pair for every published signal.
 *
 * The definition decides what is fetched, not the runtime basket, so a snapshot
 * can only ever contain the terms it publishes. The ceiling stays low because
 * these are free public APIs that throttle bursts.
 */
async function fetchAll(
  input: BuildSnapshotInput,
  signals: readonly SignalDefinition[],
): Promise<readonly SeriesFetch[]> {
  const runtimeSignals = indexSignals(signals);
  const entities = indexEntities(input.entities);
  const tasks = input.definition.signals.flatMap((signal) =>
    signal.constituents.map((constituent) => ({
      signal: runtimeSignals.get(signal.id),
      entity: entities.get(constituent.entityId),
      signalId: signal.id,
      entityId: constituent.entityId,
      titles: constituent.titles,
    })),
  );
  return mapWithConcurrency(tasks, input.concurrency ?? 2, async (task) => {
    if (task.signal === undefined || task.entity === undefined) {
      throw new Error(`definition names ${task.signalId}/${task.entityId}, which is not configured`);
    }
    try {
      // Only the target day is measured: the anchor it is compared against came
      // from the published definition, so fetching the calibration window again
      // would be waste and would exceed the source window caps.
      const context = task.titles === undefined ? undefined : { titles: task.titles };
      return await task.signal.fetchSeries(task.entity, input.targetDay, input.targetDay, context);
    } catch (error) {
      // Name the failing source: a bare "fetch failed" does not say which of
      // the signals or entities needs attention.
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${task.signalId}/${task.entityId}: ${detail}`, { cause: error });
    }
  });
}

/** Target-day volume for one constituent, or null when the source skipped the day. */
function valueOn(fetched: SeriesFetch, day: string): number | null {
  const match = fetched.observations.find((entry) => entry.day === day);
  return match === undefined ? null : match.value;
}

function scoreSignal(
  published: PublishedSignal,
  fetched: readonly SeriesFetch[],
  definition: IndexDefinition,
  targetDay: string,
): { series: SignalSeries; records: readonly SourceRecord[]; weight: number; weightScored: number } {
  const entities: EntityScore[] = published.constituents.map((constituent, position) => {
    const series = fetched[position];
    if (series === undefined) {
      throw new Error(`missing ${published.id}/${constituent.entityId} fetch`);
    }
    return scoreAgainstAnchor(
      constituent.entityId,
      valueOn(series, targetDay),
      constituent.anchor,
      targetDay,
      {
        midpoint: published.scoring.midpoint,
        pointsPerDoubling: published.scoring.pointsPerDoubling,
        minTargetValue: published.scoring.minTargetValue,
        anchorDays: definition.calibrationDays,
      },
    );
  });
  const aggregate = weightedScore(
    published.constituents.map((constituent, position) => ({
      weight: constituent.weight,
      score: entities[position]?.status === 'scored' ? entities[position].score : null,
    })),
  );
  const records = published.constituents.map((constituent, position) => {
    const series = fetched[position];
    if (series === undefined) {
      throw new Error(`missing ${published.id}/${constituent.entityId} fetch`);
    }
    return toSourceRecord(published.id, constituent.entityId, series);
  });
  const series: SignalSeries = {
    id: published.id,
    label: published.label,
    unit: published.unit,
    scoring: published.scoring,
    index: {
      score: aggregate.score === null ? null : round2(aggregate.score),
      scoredEntities: seriesScoredCount(entities),
      totalEntities: entities.length,
    },
    momentum: null,
    entities,
  };
  return { series, records, weight: published.weight, weightScored: aggregate.weightScored };
}

function seriesScoredCount(entities: readonly EntityScore[]): number {
  return entities.filter((entity) => entity.status === 'scored').length;
}

/** Published index for one signal in the reference snapshot, if it scored. */
function priorScore(reference: IndexSnapshot | null, seriesId: string | null): IndexAggregate | null {
  if (reference === null) {
    return null;
  }
  if (seriesId === null) {
    return reference.index;
  }
  return reference.series.find((entry) => entry.id === seriesId)?.index ?? null;
}

function momentumFor(
  reference: IndexSnapshot | null,
  seriesId: string | null,
  referenceDay: string,
  current: IndexAggregate,
): Momentum | null {
  const prior = priorScore(reference, seriesId);
  return momentumFrom(current.score, prior?.score ?? null, referenceDay);
}

/**
 * Builds one epoch snapshot from the published definition.
 *
 * Anchors and weights come from the definition, so the same target-day volumes
 * always produce the same level within a definition version. A source that
 * fails aborts the build instead of publishing a partial index.
 */
export async function buildSnapshot(input: BuildSnapshotInput): Promise<IndexSnapshot> {
  const signals = input.signals ?? SIGNALS;
  // Asked before anything is fetched, so a day that is still open is reported as
  // pending instead of as a basket of missing pages.
  const pending = await pendingSources(input.targetDay, signals);
  if (pending.length > 0) {
    throw new SourceDayPending(input.targetDay, pending);
  }
  const fetched = await fetchAll(input, signals);

  const built = [];
  let offset = 0;
  for (const published of input.definition.signals) {
    const slice = fetched.slice(offset, offset + published.constituents.length);
    offset += published.constituents.length;
    built.push(scoreSignal(published, slice, input.definition, input.targetDay));
  }

  const sources = built.flatMap((item) => item.records);
  const headline = weightedScore(
    built.map((item) => ({ weight: item.weight, score: item.series.index.score })),
  );
  const index: IndexAggregate = {
    score: headline.score === null ? null : round2(headline.score),
    scoredEntities: built.reduce((sum, item) => sum + item.series.index.scoredEntities, 0),
    totalEntities: built.reduce((sum, item) => sum + item.series.index.totalEntities, 0),
  };

  // Coverage at constituent granularity: a signal that scored from one of its
  // constituents has not represented the whole signal, so its missing weight
  // stays visible in the published figure.
  const weightScored = built.reduce((sum, item) => sum + item.weight * item.weightScored, 0);

  const digest = definitionDigest(input.definition);
  const referenceDay = addDays(input.targetDay, -MOMENTUM_WINDOW_DAYS);
  // A delta across two definitions compares different scales, so only a snapshot
  // computed under these exact terms can be a momentum reference.
  const reference =
    input.history?.find(
      (entry) => entry.epochDay === referenceDay && entry.definitionSha256 === digest,
    ) ?? null;
  const series = built.map((item) => ({
    ...item.series,
    momentum: momentumFor(reference, item.series.id, referenceDay, item.series.index),
  }));

  return {
    schema: SNAPSHOT_SCHEMA,
    epochDay: input.targetDay,
    generatedAt: input.now.toISOString(),
    definitionId: input.definition.id,
    definition: input.definition,
    definitionSha256: digest,
    index,
    momentum: momentumFor(reference, null, referenceDay, index),
    coverage: summarizeCoverage(series, sources, weightScored),
    series,
    sources,
  };
}

function toSourceRecord(
  signalId: string,
  entityId: string,
  fetched: SeriesFetch,
): SourceRecord {
  const observations = fetched.observations;
  return {
    entityId,
    signal: signalId,
    urls: fetched.urls,
    retrievedAt: fetched.retrievedAt,
    payloadSha256: fetched.payloadSha256,
    observations: observations.length,
    firstDay: observations[0]?.day ?? null,
    lastDay: observations[observations.length - 1]?.day ?? null,
  };
}
