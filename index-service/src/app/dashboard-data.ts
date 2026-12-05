import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidDay } from '@pulse/index-core/dates.ts';
import type { IndexSnapshot } from '@pulse/index-core/snapshot.ts';
import { ENTITY_BASKET } from '../config/entities.ts';

/**
 * The dashboard reads one generated script, not the JSON routes, so the numbers
 * it shows have to be built from the same signed snapshots the rest of the site
 * serves. Generating it here means the export cannot publish a signed epoch
 * beside a dashboard that still shows an older day.
 *
 * Everything is presentation: no score, weight or settlement term is recomputed
 * here. A file that does not parse is skipped rather than failing the export,
 * because one unreadable market spec must not keep the site offline.
 */
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;

export interface DashboardDataOptions {
  readonly snapshotsDir: string;
  readonly marketsDir: string;
  /** The app's image directory, so a constituent's lead image is found by name. */
  readonly imagesDir: string;
}

interface HistoryEntity {
  readonly value: number;
  readonly baseline: number;
  readonly level: number;
  readonly score: number;
}

interface HistoryDay {
  readonly day: string;
  readonly score: number | null;
  readonly definitionId: string;
  readonly entities: Record<string, HistoryEntity>;
}

interface DiscoveryEntryLike {
  readonly topic: string;
  readonly [key: string]: unknown;
}

interface DiscoveryRecordLike {
  readonly day: string;
  readonly contextModel?: string | null;
  readonly entries: readonly DiscoveryEntryLike[];
}

interface MarketSpec {
  readonly id?: string;
  readonly epochDay?: string;
  readonly definitionId?: string;
  readonly kind?: string;
  readonly [key: string]: unknown;
}

async function jsonFiles(dir: string, pattern: RegExp): Promise<readonly string[]> {
  try {
    return (await readdir(dir)).filter((name) => pattern.test(name)).sort();
  } catch {
    return [];
  }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Signed epochs, oldest first, read as `snapshot` payloads. */
async function snapshotDays(snapshotsDir: string): Promise<readonly (HistoryDay & { snapshot: IndexSnapshot })[]> {
  const names = await jsonFiles(snapshotsDir, DAY_FILE);
  const days: Array<HistoryDay & { snapshot: IndexSnapshot }> = [];
  for (const name of names) {
    const day = name.slice(0, 10);
    if (!isValidDay(day)) continue;
    const parsed = await readJson<{ snapshot?: IndexSnapshot }>(join(snapshotsDir, name));
    const snapshot = parsed?.snapshot;
    if (snapshot === undefined) continue;
    const entities: Record<string, HistoryEntity> = {};
    for (const entity of snapshot.series[0]?.entities ?? []) {
      if (entity.status !== 'scored') continue;
      entities[entity.entityId] = {
        value: entity.value,
        baseline: entity.baseline,
        level: entity.level,
        score: entity.score,
      };
    }
    days.push({
      day,
      score: snapshot.index.score,
      definitionId: snapshot.definitionId,
      entities,
      snapshot,
    });
  }
  return days;
}

/**
 * The newest signed snapshot the site should advertise.
 *
 * `latest.json` is written by the build, but a checkout can carry day files
 * without it, so the newest day file is the fallback.
 */
interface LatestSnapshot {
  readonly snapshot: IndexSnapshot;
  /** Key that signed the snapshot, so the page can print a complete market spec. */
  readonly signer: string | null;
}

async function latestSnapshot(
  snapshotsDir: string,
  days: readonly { day: string; snapshot: IndexSnapshot }[],
): Promise<LatestSnapshot | null> {
  const latest = await readJson<{
    snapshot?: IndexSnapshot;
    attestation?: { publicKey?: string };
  }>(join(snapshotsDir, 'latest.json'));
  if (latest?.snapshot !== undefined) {
    return { snapshot: latest.snapshot, signer: latest.attestation?.publicKey ?? null };
  }
  const newest = days.at(-1);
  if (newest === undefined) return null;
  const file = await readJson<{ attestation?: { publicKey?: string } }>(
    join(snapshotsDir, `${newest.day}.json`),
  );
  return { snapshot: newest.snapshot, signer: file?.attestation?.publicKey ?? null };
}

/** Every published board, newest first, so an archived topic keeps its page. */
async function trendDays(snapshotsDir: string): Promise<readonly DiscoveryRecordLike[]> {
  const dir = join(snapshotsDir, 'discovery');
  const names = await jsonFiles(dir, DAY_FILE);
  const boards: DiscoveryRecordLike[] = [];
  for (const name of names) {
    const record = await readJson<DiscoveryRecordLike>(join(dir, name));
    if (record !== null) boards.push(record);
  }
  return boards.reverse();
}

/** Constituent lead images, keyed by entity id, as the dashboard names them. */
async function entityImages(imagesDir: string): Promise<Record<string, string>> {
  const names = await jsonFiles(imagesDir, /^e-.+\.jpg$/);
  const map: Record<string, string> = {};
  for (const name of names) {
    map[name.slice(2, -4)] = name;
  }
  return map;
}

/**
 * Trend pictures already cached beside the dashboard, keyed by topic slug.
 *
 * The export publishes every trend day but does not fetch images, so a topic
 * published after the local cache was warmed has no file. The page needs this
 * list to tell a cached picture from a missing one: a missing local file with a
 * published image URL must use the URL, not paint a broken card.
 */
async function trendImages(imagesDir: string): Promise<Record<string, string>> {
  const names = await jsonFiles(imagesDir, /^g-.+\.jpg$/);
  const map: Record<string, string> = {};
  for (const name of names) {
    map[name.slice(2, -4)] = name;
  }
  return map;
}

/** Market specs joined with the epoch score they resolve against. */
async function markets(marketsDir: string, history: readonly HistoryDay[]): Promise<readonly unknown[]> {
  const names = await jsonFiles(marketsDir, /\.json$/);
  const joined: unknown[] = [];
  for (const name of names) {
    const spec = await readJson<MarketSpec>(join(marketsDir, name));
    // The directory also holds the vault registry, which is not a market spec.
    // A spec is what carries an id and the epoch it resolves against.
    if (spec === null || spec.id === undefined || spec.epochDay === undefined) continue;
    // Every card on the rail is settled against the index snapshot, and a
    // trend market settles on the signed discovery epoch instead. With no
    // reading here it would render as an index market with its momentum
    // threshold, so it stays on the markets page, which reads that epoch.
    if (spec.kind === 'trend-momentum') continue;
    // A subject spec settles on one entity's series, which this join does not
    // read yet. Leaving it out beats rendering it against the headline score.
    if (spec.entityId !== undefined) continue;
    const sameDay = history.find((row) => row.day === spec.epochDay);
    joined.push({
      spec,
      epochScore: sameDay?.score ?? null,
      epochDefinition: sameDay?.definitionId ?? null,
      definitionMatches:
        sameDay !== undefined && spec.definitionId !== undefined && sameDay.definitionId === spec.definitionId,
    });
  }
  return joined;
}

/**
 * Chain state for the vaults the resolver was pointed at, or null when no run
 * has produced it yet. Read, never fetched: the export must not depend on RPC,
 * and a stale file is visible on the page because it carries `checkedAt`.
 */
async function vaults(marketsDir: string): Promise<unknown | null> {
  return readJson<unknown>(join(marketsDir, 'vault-state.json'));
}

const compact = (value: unknown): string => JSON.stringify(value);

/**
 * Writes the script the dashboard loads.
 *
 * The globals are the same ones the page already reads, so nothing about the
 * dashboard had to change to stop it going stale.
 */
export async function dashboardData(options: DashboardDataOptions): Promise<string> {
  const snapshots = await snapshotDays(options.snapshotsDir);
  const latest = await latestSnapshot(options.snapshotsDir, snapshots);
  if (latest === null) {
    throw new Error('no signed snapshot to build the dashboard data from');
  }
  const history: HistoryDay[] = snapshots.map(({ snapshot: _snapshot, ...row }) => row);
  const boards = await trendDays(options.snapshotsDir);
  const discovery = boards[0] ?? { day: (latest.snapshot.epochDay ?? '').slice(0, 10), entries: [] };
  return [
    '// PULSE data, generated by the export from the signed snapshots. Do not edit.',
    `window.PULSE_INDEX = ${compact(latest.snapshot)};`,
    `window.PULSE_SIGNER = ${compact(latest.signer)};`,
    `window.PULSE_INDEX_HISTORY = ${compact(history)};`,
    `window.PULSE_MARKETS = ${compact(await markets(options.marketsDir, history))};`,
    `window.PULSE_VAULTS = ${compact(await vaults(options.marketsDir))};`,
    `window.PULSE_DISCOVERY = ${compact(discovery)};`,
    `window.PULSE_TREND_DAYS = ${compact(boards)};`,
    `window.PULSE_TREND_IMGS = ${compact(await trendImages(options.imagesDir))};`,
    `window.PULSE_IMGS = ${compact(await entityImages(options.imagesDir))};`,
    // The creatable-pulse form refuses a constituent, so the page needs the
    // basket's article titles as well as the entity ids the index publishes.
    `window.PULSE_BASKET = ${compact(ENTITY_BASKET.map((entity) => entity.wikipediaArticle))};`,
    '',
  ].join('\n');
}
