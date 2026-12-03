import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MIN_PUBLISH_CONFIDENCE } from '@pulse/index-core/coverage.ts';
import { addDays, isValidDay, toDay } from '@pulse/index-core/dates.ts';
import type { IndexDefinition } from '@pulse/index-core/index-definition.ts';
import { MOMENTUM_WINDOW_DAYS } from '@pulse/index-core/momentum.ts';
import { missingEpochDays } from '@pulse/index-core/schedule.ts';
import type { IndexSnapshot } from '@pulse/index-core/snapshot.ts';
import {
  loadOrCreateSigner,
  signSnapshot,
  verifySignedSnapshot,
  type SignedSnapshot,
} from '../adapters/attestation.ts';
import { buildSnapshot, SourceDayPending } from '../app/build-snapshot.ts';
import { ENTITY_BASKET } from '../config/entities.ts';
import { ACTIVE_DEFINITION_ID } from '../config/index-definition.ts';
import type { CliValues } from './args.ts';
import { discover } from './discover-command.ts';
import { DEFINITIONS_DIR, KEY_PATH, SNAPSHOTS_DIR } from './paths.ts';
import { loadReference, publishedDays } from './snapshots.ts';

/**
 * Reads a published definition from disk.
 *
 * Builds refuse to run without one: falling back to defaults would publish a
 * level under terms nobody can reproduce.
 */
async function loadDefinition(id: string): Promise<IndexDefinition> {
  const path = join(DEFINITIONS_DIR, `${id}.json`);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new Error(`no published definition at ${path}; run calibrate first`);
  }
  const definition = JSON.parse(text) as IndexDefinition;
  if (definition.id !== id) {
    throw new Error(`${path} defines ${definition.id}, expected ${id}`);
  }
  return definition;
}

/** What a build of one day did, so the run can report it and pick a discovery day. */
type BuildOutcome = 'published' | 'already-published' | 'pending';

async function build(
  day: string,
  force: boolean,
  definitionId: string,
): Promise<BuildOutcome> {
  if (!isValidDay(day)) {
    throw new Error(`invalid --day: ${day}`);
  }

  const dayPath = join(SNAPSHOTS_DIR, `${day}.json`);
  if (!force && existsSync(dayPath)) {
    console.log(`epoch ${day} already published, leaving it untouched (--force to replace)`);
    return 'already-published';
  }

  const newestPublished = (await publishedDays()).at(-1) ?? null;
  const reference = await loadReference(addDays(day, -MOMENTUM_WINDOW_DAYS));
  const definition = await loadDefinition(definitionId);
  let snapshot: IndexSnapshot;
  try {
    snapshot = await buildSnapshot({
      entities: ENTITY_BASKET,
      definition,
      targetDay: day,
      now: new Date(),
      history: reference === null ? [] : [reference],
    });
  } catch (error) {
    if (!(error instanceof SourceDayPending)) {
      throw error;
    }
    // A day the source has not caught up to is not a failed deployment: the
    // signed epoch already live keeps serving, and the next run publishes it.
    console.log(`${error.message}; the live epoch stays as it was`);
    return 'pending';
  }

  const coverage = snapshot.coverage;
  if (coverage.coverageRatio < MIN_PUBLISH_CONFIDENCE) {
    throw new Error(
      `refusing to publish ${day}: coverage ${coverage.coverageRatio} is below the ` +
        `${MIN_PUBLISH_CONFIDENCE} floor (${coverage.seriesScored}/${coverage.seriesExpected} series). ` +
        'A source has probably not published this day yet; retry later.',
    );
  }

  const signed = signSnapshot(snapshot, loadOrCreateSigner(KEY_PATH));
  if (!verifySignedSnapshot(signed)) {
    throw new Error('signature self-check failed, refusing to publish');
  }

  await mkdir(SNAPSHOTS_DIR, { recursive: true });
  const body = JSON.stringify(signed, null, 2);
  await writeFile(dayPath, body);
  if (newestPublished === null || day >= newestPublished) {
    await writeFile(join(SNAPSHOTS_DIR, 'latest.json'), body);
  }

  printBuildReport(day, snapshot, signed);
  return 'published';
}

/** Prints one published epoch, with the coverage and momentum it was read under. */
function printBuildReport(
  day: string,
  snapshot: IndexSnapshot,
  signed: SignedSnapshot,
): void {
  const coverage = snapshot.coverage;
  console.log(`epoch ${day}  index ${snapshot.index.score ?? 'n/a'}`);
  const momentum = snapshot.momentum;
  console.log(
    momentum === null
      ? `momentum n/a (no snapshot for ${addDays(day, -MOMENTUM_WINDOW_DAYS)} under these terms)`
      : `momentum ${momentum.score} (${momentum.delta >= 0 ? '+' : ''}${momentum.delta} points over ${momentum.windowDays}d)`,
  );
  console.log(
    `coverage ${coverage.seriesScored}/${coverage.seriesExpected} series` +
      `, ${coverage.signalsScored}/${coverage.signalsTotal} signals, coverage ${coverage.coverageRatio}` +
      `, weight scored ${coverage.weightScored}`,
  );
  for (const series of snapshot.series) {
    const seriesMomentum = series.momentum === null ? '' : `  momentum ${series.momentum.score}`;
    console.log(`${series.id}  index ${series.index.score ?? 'n/a'}${seriesMomentum}`);
    for (const entity of series.entities) {
      if (entity.status === 'scored') {
        console.log(
          `  ${entity.entityId.padEnd(14)} score ${String(entity.score).padStart(6)}` +
            `  level ${String(entity.level).padStart(8)}  ${series.unit} ${entity.value}`,
        );
      } else {
        console.log(`  ${entity.entityId.padEnd(14)} unscored: ${entity.reason}`);
      }
    }
  }
  console.log(`definition ${snapshot.definitionId} sha256 ${snapshot.definitionSha256}`);
  console.log(`signer ${signed.attestation.publicKey}`);
  console.log(`payload sha256 ${signed.attestation.payloadSha256}`);
}

/**
 * Publishes the requested day, or the trailing window when `--catch-up` is set,
 * then refreshes discovery for the newest day it published.
 */
export async function runBuild(values: CliValues): Promise<void> {
  const targetDay = typeof values.day === 'string' ? values.day : addDays(toDay(new Date()), -1);
  const force = values.force === true;
  const catchUp = values['catch-up'] === undefined ? 0 : Number(values['catch-up']);
  const days =
    catchUp === 0
      ? [targetDay]
      : missingEpochDays({ publishedDays: await publishedDays(), targetDay, limit: catchUp });
  if (days.length === 0) {
    console.log(`nothing to build: every day up to ${targetDay} is published`);
    return;
  }
  if (days.length > 1) {
    console.log(`catch-up: publishing ${days.length} days, ${days[0]} to ${days.at(-1)}`);
  }
  const definitionId =
    typeof values.definition === 'string' ? values.definition : ACTIVE_DEFINITION_ID;
  const outcomes: Array<{ day: string; outcome: BuildOutcome }> = [];
  for (const day of days) {
    outcomes.push({ day, outcome: await build(day, force, definitionId) });
  }
  const pending = outcomes.filter((entry) => entry.outcome === 'pending');
  if (pending.length > 0) {
    console.log(
      `pending: ${pending.map((entry) => entry.day).join(', ')} not published by a source yet, ` +
        'so this run leaves the index where it was',
    );
  }
  // Discovery ranks a published day's pageviews, so a pending day has nothing
  // to rank and the newest day that actually published is the one to measure.
  const newest = outcomes.filter((entry) => entry.outcome === 'published').at(-1);
  if (newest !== undefined) {
    await discover(newest.day);
  }
}
