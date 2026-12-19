import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chatConfigFromEnv, type ChatConfig } from '../adapters/chat-completion.ts';
import { fetchPageviews } from '../adapters/wikipedia-pageviews.ts';
import { fetchArticleExtract, fetchTopArticles } from '../adapters/wikipedia-top.ts';
import { resolveTrendArticle } from '../adapters/wikipedia-search.ts';
import { xSource } from '../adapters/x-source.ts';
import { fetchXTrends, X_TRENDS_WOEIDS } from '../adapters/x-trends.ts';
import type { EntityDefinition } from '../config/entities.ts';
import { mapWithConcurrency } from '@pulse/index-core/concurrency.ts';
import { addDays } from '@pulse/index-core/dates.ts';
import {
  DISCOVERY_V1,
  discoverTopics,
  rejectedCandidates,
  selectCandidates,
  type DiscoveryCandidate,
  type DiscoveredTopic,
  type DiscoveryRejection,
  type DiscoverySettings,
} from '@pulse/index-core/discovery.ts';
import type { TrendSource } from '@pulse/index-core/trend-epoch.ts';
import { imageSearchKey, resolveTopicImage, type ResolvedImage } from './topic-image.ts';
import { notesForTopics, type ContextNote } from './summaries.ts';

/** A discovered topic with the fields the page needs but the rules do not own. */
export interface DiscoveryEntry extends DiscoveredTopic {
  /** Article the numbers came from, for a reader to check. */
  readonly link: string;
  /** Lead image, null when no source had one. */
  readonly imageUrl: string | null;
  /** Page the image came from, when it came from an image search rather than an article. */
  readonly imageSource?: string;
  /** Generated context sentence, absent when no model was configured or it failed. */
  readonly context?: ContextNote;
  /** The article's own opening, present when no context note was written. */
  readonly leadSummary?: string;
  /** Page the lead was read from, for a reader to check. */
  readonly leadSource?: string;
  /** Present when the candidate came from the X trend list, not the Wikipedia ranking. */
  readonly via?: 'x';
  /** Pageview sources behind the numbers, so the signed epoch can be checked. */
  readonly sources: readonly TrendSource[];
}

/** The published record for one day of discovery. Display only, never signed. */
export interface DiscoveryRecord {
  readonly day: string;
  readonly generatedAt: string;
  readonly method: 'wikipedia-top-v1';
  readonly settings: DiscoverySettings;
  /** Model that wrote the context notes, null when none were written. */
  readonly contextModel: string | null;
  readonly entries: readonly DiscoveryEntry[];
  /**
   * Topics that were measured and dropped by a threshold, with the numbers.
   * Topics dropped by the result cap are not listed: they qualified.
   */
  readonly rejected?: readonly DiscoveryRejection[];
}

function discoveryPath(snapshotsDir: string, day: string): string {
  return join(snapshotsDir, 'discovery', `${day}.json`);
}

/** Newest day with a discovery record, or null when none was ever built. */
export async function latestDiscoveryDay(snapshotsDir: string): Promise<string | null> {
  try {
    const names = (await readdir(join(snapshotsDir, 'discovery')))
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .sort();
    const newest = names.at(-1);
    return newest === undefined ? null : newest.slice(0, 10);
  } catch {
    return null;
  }
}

/** Reads the discovery record for one day, or null when it was never built. */
export async function readDiscovery(
  snapshotsDir: string,
  day: string,
): Promise<DiscoveryRecord | null> {
  try {
    const raw = await readFile(discoveryPath(snapshotsDir, day), 'utf8');
    return JSON.parse(raw) as DiscoveryRecord;
  } catch {
    return null;
  }
}

/** One image per topic, in the order the topics were measured. */
async function resolveImages(
  topics: readonly DiscoveredTopic[],
  args: {
    readonly imageSearchKey?: string | null;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<readonly ResolvedImage[]> {
  const searchKey = args.imageSearchKey === undefined ? imageSearchKey() : args.imageSearchKey;
  return mapWithConcurrency(topics, 2, (topic) =>
    resolveTopicImage(topic, {
      searchKey,
      ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
    }),
  );
}

/** Longest lead kept on a card; the full article is one click away. */
const MAX_LEAD_CHARS = 400;

/**
 * The article's own opening for topics the model did not write a note for.
 *
 * A build without a key, or a completion that fails, must not leave a card with
 * nothing to read. The lead is used verbatim and labelled as Wikipedia's, and
 * one unreadable article is skipped rather than failing the day.
 */
async function leadFallbacks(args: {
  readonly topics: readonly DiscoveredTopic[];
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
}): Promise<ReadonlyMap<string, { readonly text: string; readonly url: string }>> {
  if (args.topics.length === 0) {
    return new Map();
  }
  const log = args.log ?? (() => undefined);
  const options = args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl };
  const written = await mapWithConcurrency(args.topics, 2, async (topic) => {
    try {
      const article = await fetchArticleExtract(topic.article, options);
      if (article === null || article.extract === '') {
        return null;
      }
      const text = article.extract.length > MAX_LEAD_CHARS
        ? `${article.extract.slice(0, MAX_LEAD_CHARS).replace(/\s+\S*$/, '')}…`
        : article.extract;
      return [topic.article, { text, url: article.url }] as const;
    } catch (error) {
      log(`lead skipped for ${topic.article}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  });
  return new Map(
    written.filter(
      (entry): entry is readonly [string, { readonly text: string; readonly url: string }] => entry !== null,
    ),
  );
}

/**
 * Joins each topic with its lead image and, when a model is configured, one
 * sentence of context. Context is optional by design: a build without a key
 * publishes the same numbers with a Wikipedia lead rather than failing.
 */
async function buildEntries(args: {
  readonly topics: readonly DiscoveredTopic[];
  readonly images: readonly ResolvedImage[];
  readonly day: string;
  readonly summary: ChatConfig | null;
  readonly sourcesByArticle: ReadonlyMap<string, readonly TrendSource[]>;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
}): Promise<readonly DiscoveryEntry[]> {
  const notes = args.summary === null
    ? new Map<string, ContextNote>()
    : await notesForTopics({
        topics: args.topics,
        day: args.day,
        config: args.summary,
        ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
        ...(args.log === undefined ? {} : { log: args.log }),
      });
  // Whatever the model did not cover still gets the article's own opening.
  const leads = await leadFallbacks({
    topics: args.topics.filter((topic) => !notes.has(topic.article)),
    ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
    ...(args.log === undefined ? {} : { log: args.log }),
  });
  return args.topics.map((topic, index) => {
    const context = notes.get(topic.article);
    const lead = context === undefined ? leads.get(topic.article) : undefined;
    const image = args.images[index] ?? { url: null, source: null };
    return {
      ...topic,
      link: `https://en.wikipedia.org/wiki/${encodeURIComponent(topic.article)}`,
      imageUrl: image.url,
      ...(image.source === null ? {} : { imageSource: image.source }),
      sources: args.sourcesByArticle.get(topic.article) ?? [],
      ...(context === undefined ? {} : { context }),
      ...(lead === undefined ? {} : { leadSummary: lead.text, leadSource: lead.url }),
    };
  });
}

/** Pageview series per candidate. A failing article becomes an empty series. */
async function measureCandidates(
  articles: readonly string[],
  day: string,
  settings: DiscoverySettings,
  now: Date,
  fetchImpl: typeof fetch | undefined,
): Promise<readonly (DiscoveryCandidate & { sources: readonly TrendSource[] })[]> {
  return mapWithConcurrency(articles, 2, async (article) => {
    try {
      const fetched = await fetchPageviews(
        article,
        addDays(day, -settings.baselineWindowDays),
        day,
        { now: () => now, ...(fetchImpl === undefined ? {} : { fetchImpl }) },
      );
      const sources = fetched.urls.map((url) => ({
        url,
        retrievedAt: fetched.retrievedAt,
        payloadSha256: fetched.payloadSha256,
      }));
      return { article, observations: fetched.observations, sources };
    } catch {
      return { article, observations: [], sources: [] };
    }
  });
}

/** Trends resolved per build. The lower half of the list rarely maps to an article. */
const X_CANDIDATE_LIMIT = 12;

/**
 * Resolves the day's X trends to Wikipedia articles.
 *
 * Rank is used only to pick which trends are worth the lookup. Nothing from the
 * X response is published as a number: the resolved articles go through the same
 * pageview measurement as the rest of discovery.
 */
async function xCandidates(
  args: {
    readonly xApiKey?: string | null;
    readonly fetchImpl?: typeof fetch;
    readonly log?: (line: string) => void;
  },
  basketArticles: ReadonlySet<string>,
): Promise<readonly string[]> {
  // An injected key is for the original host, and explicit null disables X.
  const source = args.xApiKey === undefined
    ? xSource()
    : args.xApiKey === null ? null : { apiKey: args.xApiKey };
  if (source === null) {
    return [];
  }
  try {
    const lists: Awaited<ReturnType<typeof fetchXTrends>>[] = [];
    for (const [index, woeid] of X_TRENDS_WOEIDS.entries()) {
      if (index > 0) {
        // One request every five seconds on the free tier, so the lists are
        // read in sequence rather than as a burst.
        await new Promise((resolve) => setTimeout(resolve, 5500));
      }
      lists.push(
        await fetchXTrends({
          ...source,
          woeid,
          ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
        }),
      );
    }
    // The same phrase can rank in both lists, so names are merged on their best
    // rank before anything is resolved.
    const byName = new Map<string, { name: string; rank: number }>();
    for (const list of lists) {
      for (const trend of list.trends) {
        const current = byName.get(trend.name.toLowerCase());
        if (current === undefined || trend.rank < current.rank) {
          byName.set(trend.name.toLowerCase(), trend);
        }
      }
    }
    const ranked = [...byName.values()].sort((a, b) => a.rank - b.rank);
    const resolved = await mapWithConcurrency(
      ranked.slice(0, X_CANDIDATE_LIMIT),
      2,
      (trend) =>
        resolveTrendArticle(
          trend.name,
          args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl },
        ),
    );
    const articles: string[] = [];
    for (const article of resolved) {
      if (article === null) continue;
      if (basketArticles.has(article) || articles.includes(article)) continue;
      articles.push(article);
    }
    args.log?.(`x trends: ${ranked.length} listed, ${articles.length} resolved`);
    return articles;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    args.log?.(`x trends skipped: ${detail}`);
    return [];
  }
}

/**
 * The other half of a day: every measured topic a threshold dropped, and which.
 *
 * Published so a NO resolution can be checked after the fact. Without this, a
 * reader can see what made the page and never what was held back.
 */
export async function rejectionsPayload(snapshotsDir: string, day: string): Promise<string> {
  const record = await readDiscovery(snapshotsDir, day);
  return JSON.stringify(
    {
      day,
      method: record?.method ?? 'wikipedia-top-v1',
      settings: record?.settings ?? DISCOVERY_V1,
      rejected: record?.rejected ?? [],
    },
    null,
    2,
  );
}

/**
 * Finds what trended that day outside the basket and caches the result.
 *
 * Runs at build time, not per request: the page stays a static artifact and a
 * reader never waits on Wikipedia. A candidate that fails is dropped rather than
 * failing the day, because discovery is presentation and the signed epoch has
 * already been published by the time this runs.
 */
export async function refreshDiscovery(args: {
  readonly day: string;
  readonly basket: readonly EntityDefinition[];
  readonly snapshotsDir: string;
  readonly now?: Date;
  readonly settings?: DiscoverySettings;
  readonly summary?: ChatConfig | null;
  /** Overrides the env key; null disables the X trend list. */
  readonly xApiKey?: string | null;
  /** Overrides the env key; null disables image search. */
  readonly imageSearchKey?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
}): Promise<DiscoveryRecord> {
  const settings = args.settings ?? DISCOVERY_V1;
  const now = args.now ?? new Date();
  const top = await fetchTopArticles(args.day, {
    now: () => now,
    ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
  });
  const basketArticles = new Set(args.basket.map((entity) => entity.wikipediaArticle));

  // The X list is a second way in for topics the Wikipedia ranking did not put
  // near the top. Without a key it is skipped silently: discovery is optional
  // and must never hold up a signed epoch.
  const xArticles = await xCandidates(args, basketArticles);
  const candidates = [
    ...selectCandidates(
      top.articles,
      basketArticles,
      settings.candidateLimit,
      settings.excludedTopicPrefixes,
    ),
    ...xArticles,
  ].filter((article, index, all) => all.indexOf(article) === index);

  const measured = await measureCandidates(candidates, args.day, settings, now, args.fetchImpl);

  const sourcesByArticle = new Map(measured.map((entry) => [entry.article, entry.sources]));
  const topics = discoverTopics(measured, args.day, settings);
  const images = await resolveImages(topics, args);

  const summary = args.summary === undefined ? chatConfigFromEnv() : args.summary;
  if (summary === null) {
    // A board without notes looks like a model that failed on every topic, so
    // the reason is logged where the build ran.
    args.log?.('context notes skipped: PULSE_SUMMARY_API_KEY is not set');
  }
  const built = await buildEntries({
    topics,
    images,
    day: args.day,
    summary,
    sourcesByArticle,
    ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
    ...(args.log === undefined ? {} : { log: args.log }),
  });
  const fromX = new Set(xArticles);
  const entries = built.map((entry) =>
    fromX.has(entry.article) ? { ...entry, via: 'x' as const } : entry,
  );

  const record: DiscoveryRecord = {
    day: args.day,
    generatedAt: now.toISOString(),
    method: 'wikipedia-top-v1',
    settings,
    contextModel: summary === null ? null : summary.model,
    entries,
    rejected: rejectedCandidates(measured, args.day, settings),
  };

  const path = discoveryPath(args.snapshotsDir, args.day);
  await mkdir(join(args.snapshotsDir, 'discovery'), { recursive: true });
  await writeFile(path, JSON.stringify(record, null, 2));
  return record;
}
