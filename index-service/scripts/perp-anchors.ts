/**
 * Calibrates and signs the perp anchors.
 *
 * The math is the index math: a 180-day median per entity, scored with
 * pulse-level-v1 and signed by the index signer. This edition reads English
 * Wikipedia pageviews only. Global pageviews and Hacker News can be added as a
 * new signal edition without changing the perp accounts.
 *
 * `PULSE_PERP_DAY` chooses the target day; if that day's pageviews are still
 * pending, the previous two days are tried so the tape always has a fresh
 * anchor inside its 48-hour window.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { addDays } from '@pulse/index-core/dates.ts';
import { loadSignerIfPresent, signSnapshot } from '../src/adapters/attestation.ts';
import { fetchPageviews } from '../src/adapters/wikipedia-pageviews.ts';
import { buildSnapshot, SourceDayPending } from '../src/app/build-snapshot.ts';
import { buildDefinition } from '../src/app/calibration.ts';
import { PERP_ENTITIES } from '../src/config/entities.ts';
import { SIGNALS } from '../src/config/signals.ts';
import { KEY_PATH, REPO_ROOT, SNAPSHOTS_DIR } from '../src/cli/paths.ts';

const BASE_DAY = process.env.PULSE_PERP_BASE ?? '2026-11-17';
const REQUESTED_DAY = process.env.PULSE_PERP_DAY ?? '2026-12-07';
const DAYS = 180;
const ID = 'pulse-perps-v1';

const entities = PERP_ENTITIES;

const english = SIGNALS.find((signal) => signal.id === 'wikipedia-pageviews');
if (english === undefined) {
  throw new Error('the English pageview signal is not configured');
}

// The perp edition has one signal, so it carries the full weight. The score
// math is unchanged; only the signal mix differs from the three-signal index.
const perpEnglish = { ...english, weight: 1 };

const startDay = addDays(BASE_DAY, -(DAYS - 1));
const observations = new Map();
for (const entity of entities) {
  const fetched = await fetchPageviews(entity.wikipediaArticle, startDay, BASE_DAY);
  observations.set(`wikipedia-pageviews/${entity.id}`, fetched.observations);
  console.log(`${entity.id}: ${fetched.observations.length} days`);
}

const definition = buildDefinition({
  id: ID,
  baseDay: BASE_DAY,
  entities,
  signals: [perpEnglish],
  observations,
  calibrationDays: DAYS,
});

const targets = [
  REQUESTED_DAY,
  addDays(REQUESTED_DAY, -1),
  addDays(REQUESTED_DAY, -2),
];
let snapshot: Awaited<ReturnType<typeof buildSnapshot>> | null = null;
for (const targetDay of targets) {
  try {
    snapshot = await buildSnapshot({
      entities,
      definition,
      targetDay,
      now: new Date(),
      signals: [perpEnglish],
    });
    console.log(`target ${targetDay}`);
    break;
  } catch (error) {
    if (error instanceof SourceDayPending) {
      console.warn(`pending ${targetDay}: ${error.message}`);
      continue;
    }
    throw error;
  }
}
if (snapshot === null) {
  throw new Error(`no published pageview day among ${targets.join(', ')}`);
}

const signer = loadSignerIfPresent(KEY_PATH);
if (signer === null) {
  throw new Error(`no signer at ${KEY_PATH}`);
}
const signed = signSnapshot(snapshot, signer);
const day = snapshot.epochDay;
const dir = join(SNAPSHOTS_DIR, 'perp-anchors');
await mkdir(dir, { recursive: true });
const body = `${JSON.stringify(signed, null, 2)}\n`;
await writeFile(join(dir, `${day}.json`), body);
await writeFile(join(dir, 'latest.json'), body);

const series = snapshot.series[0];
if (series === undefined) {
  throw new Error('the perp snapshot has no series');
}
const anchors = Object.fromEntries(
  series.entities
    .filter((entity) => entity.status === 'scored')
    .map((entity) => [
      entity.entityId,
      {
        score: entity.score,
        value: entity.value,
        baseline: entity.baseline,
        level: entity.level,
        day: entity.day,
      },
    ]),
);
const dashboard =
  `window.PULSE_PERP_ANCHORS = ${JSON.stringify({
    day,
    id: ID,
    signer: signed.attestation.publicKey,
    entities: anchors,
  })};\n`;
await writeFile(join(REPO_ROOT, 'app', 'dashboard', 'perp-anchors.js'), dashboard);
console.log(
  `signed ${Object.keys(anchors).length}/${entities.length} anchors for ${day} by ${signed.attestation.publicKey}`,
);
