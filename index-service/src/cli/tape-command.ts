/**
 * `pulse tape` reads the live attention basket and prints a signed tick.
 *
 * The basket is fetched as a whole because the scorer needs a cross-section:
 * one entity's count means little without the other six in the same window. X
 * is the paced source, one request every five seconds, so a full basket run is
 * about forty seconds. The requested entity is fetched last so its reading is
 * the freshest in the tick.
 *
 * X is metered at five credits per post returned, so one basket tick spends
 * about seven hundred credits, and the vendor key is optional: without it the
 * tape runs on Bluesky and Wikipedia edits alone, and the scorer drops the X
 * weight instead of failing the run.
 */

import { existsSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { mentionsTopic } from '@pulse/index-core/social.ts';
import { loadSignerIfPresent } from '../adapters/attestation.ts';
import { fetchBlueskyLatest, BLUESKY_TAPE_LIMIT } from '../adapters/bluesky.ts';
import { fetchTwexPage, TWEX_KEY_ENV, TWEX_PAGE_SIZE } from '../adapters/twex.ts';
import { fetchRecentChanges } from '../adapters/wikipedia-recent-changes.ts';
import { ENTITY_BASKET, type EntityDefinition } from '../config/entities.ts';
import {
  sampleEdits,
  samplePosts,
  type TapePost,
  type WikipediaEdit,
} from '../tape/sample.ts';
import {
  scoreTape,
  TAPE_CONFIG,
  TAPE_SOURCES,
  type TapeScore,
  type TapeSource,
  type TapeSourceSample,
} from '../tape/score.ts';
import { buildTick } from '../tape/tick.ts';
import { anchorFor, readAnchorSnapshot, type AnchorSnapshot } from '../tape/anchor.ts';
import { combineTilt, pricedScore, tapeTilt, TAPE_TILT_BAND } from '../tape/tilt.ts';
import { NewsTape, type NewsReading } from '../tape/news.ts';
import { TrendsTape, type TrendReading } from '../tape/trends.ts';
import { TRENDS_KEY_ENV } from '../adapters/serp-trends.ts';
import type { CliValues } from './args.ts';
import { KEY_PATH, NEWS_PATH, SERVICE_ROOT, SNAPSHOTS_DIR, TRENDS_PATH } from './paths.ts';

type PostRead =
  | { readonly ok: true; readonly rows: readonly TapePost[]; readonly fetchedAt: Date }
  | { readonly ok: false; readonly error: string };

type EditRead =
  | {
      readonly ok: true;
      readonly rows: readonly WikipediaEdit[];
      readonly capped: boolean;
      readonly fetchedAt: Date;
    }
  | { readonly ok: false; readonly error: string };

interface RawEntity {
  readonly entity: EntityDefinition;
  readonly x: PostRead;
  readonly bluesky: PostRead;
}

type History = Record<string, Partial<Record<TapeSource, number[]>>>;

const DEFAULT_INTERVAL_SEC = 45;
const MIN_INTERVAL_SEC = 10;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** Loads `.env.local` and `.env` without overriding a variable set in the shell. */
function loadEnv(): void {
  const dirs = [process.cwd(), SERVICE_ROOT];
  for (const dir of dirs) {
    for (const name of ['.env.local', '.env']) {
      const path = resolve(dir, name);
      if (existsSync(path)) process.loadEnvFile(path);
    }
  }
}

function errorSample(source: TapeSource, error: string): TapeSourceSample {
  return {
    source,
    rawCount: 0,
    effectiveCount: 0,
    authors: 0,
    spanSec: 0,
    capped: false,
    error,
    ageSec: 0,
  };
}

async function readX(entity: EntityDefinition, apiKey: string): Promise<PostRead> {
  try {
    const page = await fetchTwexPage({ apiKey, term: entity.label });
    return { ok: true, rows: page.posts, fetchedAt: page.fetchedAt };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

async function readBluesky(entity: EntityDefinition): Promise<PostRead> {
  try {
    const page = await fetchBlueskyLatest({ term: entity.label, limit: BLUESKY_TAPE_LIMIT });
    return { ok: true, rows: page.posts, fetchedAt: page.fetchedAt };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

function hasWholeWord(text: string, word: string): boolean {
  if (word === '') return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${word}($|[^\\p{L}\\p{N}])`, 'u').test(text);
}

/**
 * Whether a post is about the entity.
 *
 * The panel's exact-phrase rule is right for a strip but too strict for a tape:
 * a search for "Elon Musk" returns posts that say only "Musk" or only "Elon",
 * and those are still attention on the person. For a multi-word person label the
 * surname is enough; single-word labels keep the exact-word rule, with the
 * entity's co-terms where the word is ambiguous (Solana).
 */
function matchesEntity(entity: EntityDefinition): (post: TapePost) => boolean {
  const words = entity.label.split(/\s+/).filter((word) => word.length >= 3);
  const surname = words.length > 1 ? (words[words.length - 1] ?? '').toLowerCase() : '';
  return (post) => {
    if (mentionsTopic(post.text, entity.label, entity.socialTerms)) return true;
    if (surname === '') return false;
    return hasWholeWord(post.text.toLowerCase(), surname);
  };
}

function samplesFor(raw: RawEntity, wiki: EditRead, at: Date): readonly TapeSourceSample[] {
  const matches = matchesEntity(raw.entity);
  const x = raw.x.ok
    ? samplePosts({
        source: 'x',
        posts: raw.x.rows,
        now: at,
        windowSec: TAPE_CONFIG.windowSec,
        pageSize: TWEX_PAGE_SIZE,
        matches,
        fetchedAt: raw.x.fetchedAt,
      })
    : errorSample('x', raw.x.error);
  const bluesky = raw.bluesky.ok
    ? samplePosts({
        source: 'bluesky',
        posts: raw.bluesky.rows,
        now: at,
        windowSec: TAPE_CONFIG.windowSec,
        pageSize: BLUESKY_TAPE_LIMIT,
        matches,
        fetchedAt: raw.bluesky.fetchedAt,
      })
    : errorSample('bluesky', raw.bluesky.error);
  const wikipedia = wiki.ok
    ? sampleEdits({
        edits: wiki.rows,
        now: at,
        windowSec: TAPE_CONFIG.windowSec,
        capped: wiki.capped,
        fetchedAt: wiki.fetchedAt,
      })
    : errorSample('wikipedia', wiki.error);
  return [x, bluesky, wikipedia];
}

/**
 * Builds one entity's tick from its tape score, its news reading and the level.
 *
 * With no readable snapshot there is nothing to anchor to, so the tape score is
 * the price and the tick leaves `anchor` out rather than inventing a level.
 */
function tickFor(input: {
  readonly entity: EntityDefinition;
  readonly score: TapeScore;
  readonly anchorSource: AnchorSnapshot | null;
  readonly news: NewsReading;
  readonly trends: TrendReading;
  readonly at: Date;
  readonly signer: ReturnType<typeof loadSignerIfPresent>;
}): ReturnType<typeof buildTick> {
  const hasSignal = input.score.sources.some((entry) => entry.appliedWeight > 0);
  const tilt = combineTilt({
    news: input.news.tilt,
    trends: input.trends.tilt,
    tape: tapeTilt(input.score.score, hasSignal),
  });
  const base = {
    entityId: input.entity.id,
    label: input.entity.label,
    at: input.at,
    score: input.score,
    signer: input.signer,
    news: {
      count: input.news.count,
      baseline: input.news.baseline,
      z: input.news.z,
      tilt: input.news.tilt,
      status: input.news.status,
      hour: input.news.hour,
      samples: input.news.samples,
      error: input.news.error,
    },
    trends: {
      recent: input.trends.recent,
      baseline: input.trends.baseline,
      ratio: input.trends.ratio,
      tilt: input.trends.tilt,
      status: input.trends.status,
      fetchedAt: input.trends.fetchedAt,
      ageHours: input.trends.ageHours,
      points: input.trends.points,
      error: input.trends.error,
    },
  };
  const reading = input.anchorSource === null ? null : anchorFor(input.anchorSource, input.entity.id, input.at);
  if (reading === null) return buildTick(base);
  return buildTick({
    ...base,
    priced: pricedScore(reading, tilt),
    anchor: {
      day: reading.day,
      score: reading.score,
      ageHours: reading.ageHours,
      stale: reading.stale,
      tilt,
      band: TAPE_TILT_BAND,
      signals: reading.signals,
      source: reading.source,
      signer: reading.signer,
    },
  });
}

function crossSectionOf(
  samplesByEntity: ReadonlyMap<string, readonly TapeSourceSample[]>,
): Record<TapeSource, number[]> {
  const crossSection: Record<TapeSource, number[]> = {
    x: [],
    bluesky: [],
    wikipedia: [],
  };
  for (const samples of samplesByEntity.values()) {
    for (const source of TAPE_SOURCES) {
      const sample = samples.find((entry) => entry.source === source);
      if (sample !== undefined && sample.error === null) {
        crossSection[source].push(sample.effectiveCount);
      }
    }
  }
  return crossSection;
}

function addHistory(
  history: History,
  samplesByEntity: ReadonlyMap<string, readonly TapeSourceSample[]>,
): void {
  const keep = TAPE_CONFIG.baselineSamples * 2;
  for (const [entityId, samples] of samplesByEntity) {
    const record = history[entityId] ?? {};
    for (const source of TAPE_SOURCES) {
      const sample = samples.find((entry) => entry.source === source);
      if (sample === undefined || sample.error !== null) continue;
      const counts = record[source] ?? [];
      counts.push(sample.effectiveCount);
      if (counts.length > keep) {
        counts.splice(0, counts.length - keep);
      }
      record[source] = counts;
    }
    history[entityId] = record;
  }
}

export async function runTape(values: CliValues): Promise<void> {
  loadEnv();

  const entityId = typeof values.entity === 'string' ? values.entity : 'elon-musk';
  const entity = ENTITY_BASKET.find((entry) => entry.id === entityId);
  if (entity === undefined) {
    throw new Error(
      `unknown entity: ${entityId}; choose ${ENTITY_BASKET.map((entry) => entry.id).join(', ')}`,
    );
  }

  // A missing key is not a failure: two free sources still answer, and the
  // scorer renormalises over the ones that did.
  const apiKey = process.env[TWEX_KEY_ENV]?.trim() ?? '';
  const xEnabled = apiKey !== '';
  if (!xEnabled) {
    console.error(`warning: ${TWEX_KEY_ENV} is not set, running without X`);
  }

  const noSign = values['no-sign'] === true;
  const signer = noSign ? null : loadSignerIfPresent(KEY_PATH);
  if (!noSign && signer === null) {
    throw new Error(`signing key missing at ${KEY_PATH}; pass --no-sign to print unsigned`);
  }

  const watch = values.watch === true;
  const intervalRaw = typeof values.interval === 'string' ? Number(values.interval) : Number.NaN;
  const intervalSec =
    Number.isFinite(intervalRaw) && intervalRaw >= MIN_INTERVAL_SEC
      ? intervalRaw
      : DEFAULT_INTERVAL_SEC;
  const out = typeof values.out === 'string' ? resolve(process.cwd(), values.out) : null;
  if (out !== null) {
    await mkdir(dirname(out), { recursive: true });
  }

  const newsTape = await NewsTape.open(NEWS_PATH);
  // Search interest is bought, so a missing key disables the source instead of
  // failing the run. The tilt renormalises over whatever still speaks.
  const trendsKey = process.env[TRENDS_KEY_ENV]?.trim() ?? '';
  if (trendsKey === '') {
    console.error(`warning: ${TRENDS_KEY_ENV} is not set, running without search interest`);
  }
  const trendsTape = await TrendsTape.open({ path: TRENDS_PATH, apiKey: trendsKey });
  const history: History = {};
  const previous: Record<string, number | null> = {};
  let lastBaselineAt: Date | null = null;

  // The requested entity goes last so the paced X fetch leaves it freshest.
  const ordered: readonly EntityDefinition[] = [
    ...ENTITY_BASKET.filter((entry) => entry.id !== entity.id),
    entity,
  ];

  for (;;) {
    const started = Date.now();
    const raws: RawEntity[] = [];
    for (const entry of ordered) {
      const x: PostRead = xEnabled
        ? await readX(entry, apiKey)
        : { ok: false, error: `${TWEX_KEY_ENV} is not set` };
      const bluesky = await readBluesky(entry);
      raws.push({ entity: entry, x, bluesky });
    }

    // The tick time is after the paced X reads. Earlier sources carry their age
    // in the tick, so a stale western reading is visible rather than hidden.
    const at = new Date();
    const wikiByEntity = new Map<string, EditRead>();
    for (const raw of raws) {
      try {
        const page = await fetchRecentChanges({
          article: raw.entity.wikipediaArticle,
          now: at,
          windowSec: TAPE_CONFIG.windowSec,
        });
        wikiByEntity.set(raw.entity.id, {
          ok: true,
          rows: page.edits,
          capped: page.capped,
          fetchedAt: page.fetchedAt,
        });
      } catch (error) {
        wikiByEntity.set(raw.entity.id, { ok: false, error: message(error) });
      }
    }

    const samplesByEntity = new Map<string, readonly TapeSourceSample[]>();
    for (const raw of raws) {
      const wiki = wikiByEntity.get(raw.entity.id);
      if (wiki === undefined) {
        throw new Error(`wikipedia read missing for ${raw.entity.id}`);
      }
      samplesByEntity.set(raw.entity.id, samplesFor(raw, wiki, at));
    }

    const crossSection = crossSectionOf(samplesByEntity);
    const scores = new Map<string, TapeScore>();
    // One snapshot read per cycle, shared by every entity in this tick.
    const anchorSource = await readAnchorSnapshot({ snapshotsDir: SNAPSHOTS_DIR, now: at });
    for (const raw of raws) {
      const samples = samplesByEntity.get(raw.entity.id);
      if (samples === undefined) {
        throw new Error(`samples missing for ${raw.entity.id}`);
      }
      const entityHistory = history[raw.entity.id];
      scores.set(
        raw.entity.id,
        scoreTape({
          entityId: raw.entity.id,
          samples,
          ...(entityHistory === undefined ? {} : { history: entityHistory }),
          crossSection,
          previousScore: previous[raw.entity.id] ?? null,
        }),
      );
    }

    const score = scores.get(entity.id);
    if (score === undefined) {
      throw new Error(`score missing for ${entity.id}`);
    }
    // Every entity was scored in this run, so every entity gets a tick. The
    // JSONL is the tape the dashboard and the perp read; printing only the
    // requested entity keeps the CLI's contract, but writing only that one
    // would leave the other six names without a market.
    const signedById = new Map<string, ReturnType<typeof buildTick>>();
    for (const raw of raws) {
      const entityScore = scores.get(raw.entity.id);
      if (entityScore === undefined) continue;
      const news = await newsTape.read(raw.entity.id, raw.entity.hackerNewsQuery, at);
      const trends = await trendsTape.read(raw.entity.id, raw.entity.label, at);
      signedById.set(
        raw.entity.id,
        tickFor({ entity: raw.entity, score: entityScore, anchorSource, news, trends, at, signer }),
      );
    }
    const signed = signedById.get(entity.id);
    if (signed === undefined) {
      throw new Error(`tick missing for ${entity.id}`);
    }

    if (out !== null) {
      const rows = [...signedById.values()].map((tick) => JSON.stringify(tick)).join('\n');
      await appendFile(out, `${rows}\n`, 'utf8');
    }
    console.log(JSON.stringify(signed, null, watch ? 0 : 2));

    if (lastBaselineAt === null) {
      lastBaselineAt = at;
    } else if (at.getTime() - lastBaselineAt.getTime() >= TAPE_CONFIG.windowSec * 1000) {
      addHistory(history, samplesByEntity);
      lastBaselineAt = at;
    }
    for (const [id, result] of scores) {
      previous[id] = result.score;
    }

    if (!watch) return;
    const delay = Math.max(0, intervalSec * 1000 - (Date.now() - started));
    await sleep(delay);
  }
}
