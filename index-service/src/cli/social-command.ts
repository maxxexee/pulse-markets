import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SOCIAL_PANEL_SCHEMA, summarizeTopic } from '@pulse/index-core/social.ts';
import type { SocialPanel, SocialPost, SocialTopicPanel } from '@pulse/index-core/social.ts';
import { fetchBlueskyTopics } from '../adapters/bluesky.ts';
import { xSource, type XSource } from '../adapters/x-source.ts';
import { fetchSocialPanel, fetchSocialTopics, SOCIAL_KEY_ENV } from '../adapters/twitter.ts';
import { latestDiscoveryDay, readDiscovery } from '../app/discovery.ts';
import { ENTITY_BASKET } from '../config/entities.ts';
import {
  socialQuery,
  socialTopicQueries,
  type SocialTopicSpec,
} from '../config/social.ts';
import { SNAPSHOTS_DIR } from './paths.ts';
import { readJsonFile } from './snapshots.ts';

/** The site-wide panel as the vendor returned it. */
interface CombinedPanel {
  readonly posts: readonly SocialPost[];
  readonly totals: SocialPanel['totals'];
  readonly query: string;
  readonly truncated: boolean;
}

interface VendorPanels {
  readonly combined: CombinedPanel | null;
  readonly xTopics: Record<string, SocialTopicPanel>;
}

/** What the published panel looked like, read back when the vendor has no answer. */
interface PublishedSocial {
  readonly posts?: readonly SocialPost[];
  readonly totals?: SocialPanel['totals'];
}

/** One error line without a stack, for a command that has to keep going. */
function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fetches the X panels, or nothing when no key is set.
 *
 * A vendor outage is logged and leaves these panels out, so a paid API being
 * down never stops the free per-page strips from being written.
 */
async function fetchVendorPanels(
  specs: readonly SocialTopicSpec[],
  source: XSource | null,
  now: Date,
): Promise<VendorPanels> {
  if (source === null) {
    console.log(`social panel not configured: set BLIPBIRD_API_KEY or ${SOCIAL_KEY_ENV} to fetch it`);
    return { combined: null, xTopics: {} };
  }
  let combined: CombinedPanel | null = null;
  try {
    const panel = await fetchSocialPanel({
      ...source,
      query: socialQuery(ENTITY_BASKET),
      now,
    });
    combined = {
      posts: panel.posts,
      totals: panel.totals,
      query: panel.query,
      truncated: panel.truncated,
    };
  } catch (error) {
    console.log(`social panel kept as published: ${detail(error)}`);
  }
  let xTopics: Record<string, SocialTopicPanel> = {};
  try {
    xTopics = await fetchSocialTopics({
      ...source,
      topics: specs,
      now,
      log: (line) => console.log(line),
    });
  } catch (error) {
    console.log(`social topics not read from X: ${detail(error)}`);
  }
  return { combined, xTopics };
}

/**
 * One list per page: both networks, most liked first.
 *
 * Two lines are shown, so the ranking decides which posts a reader sees.
 */
function mergeTopicPanels(
  specs: readonly SocialTopicSpec[],
  xTopics: Record<string, SocialTopicPanel>,
  bluesky: Record<string, SocialTopicPanel>,
): Record<string, SocialTopicPanel> {
  const topics: Record<string, SocialTopicPanel> = {};
  for (const spec of specs) {
    const posts = [...(xTopics[spec.key]?.posts ?? []), ...(bluesky[spec.key]?.posts ?? [])].sort(
      (a, b) => b.likes - a.likes,
    );
    if (posts.length === 0) continue;
    topics[spec.key] = summarizeTopic({ label: spec.label, query: spec.query, posts });
  }
  return topics;
}

/** Writes the panel, falling back to the published copy when the vendor had none. */
async function writeSocialPanel(args: {
  readonly now: Date;
  readonly combined: CombinedPanel | null;
  readonly previous: PublishedSocial | null;
  readonly topics: Record<string, SocialTopicPanel>;
}): Promise<{ posts: number; likes: number; truncated: boolean }> {
  const posts = args.combined?.posts ?? args.previous?.posts ?? [];
  const totals =
    args.combined?.totals ??
    args.previous?.totals ?? {
      posts: 0,
      likes: 0,
      views: 0,
    };
  const truncated = args.combined?.truncated ?? false;
  await mkdir(SNAPSHOTS_DIR, { recursive: true });
  await writeFile(
    join(SNAPSHOTS_DIR, 'social.json'),
    JSON.stringify(
      {
        schema: SOCIAL_PANEL_SCHEMA,
        fetchedAt: args.now.toISOString(),
        query: args.combined?.query ?? socialQuery(ENTITY_BASKET),
        settlementWeight: 0,
        posts,
        totals,
        truncated,
        topics: args.topics,
      },
      null,
      2,
    ),
  );
  return { posts: totals.posts, likes: totals.likes, truncated };
}

/**
 * Publishes the social panel beside the index.
 *
 * This is a separate command on purpose: an epoch build must not depend on a
 * paid, authenticated API, and a missing key leaves the panel unpublished
 * rather than empty.
 */
export async function runSocial(): Promise<void> {
  const now = new Date();
  const day = await latestDiscoveryDay(SNAPSHOTS_DIR);
  const record = day === null ? null : await readDiscovery(SNAPSHOTS_DIR, day);
  const specs = socialTopicQueries(
    ENTITY_BASKET,
    (record?.entries ?? []).map((entry) => entry.topic),
  );

  // Bluesky first, because it is free and keyless: whatever the paid vendor is
  // doing, the pages get posts. A page is merged below rather than replaced.
  const bluesky = await fetchBlueskyTopics(specs, {
    now,
    log: (line) => console.log(line),
  });
  const { combined, xTopics } = await fetchVendorPanels(specs, xSource(), now);
  const topics = mergeTopicPanels(specs, xTopics, bluesky);

  if (Object.keys(topics).length === 0 && combined === null) {
    console.log('social panel left as published: no source returned posts');
    return;
  }

  const previous = await readJsonFile<PublishedSocial>(join(SNAPSHOTS_DIR, 'social.json'));
  const written = await writeSocialPanel({ now, combined, previous, topics });
  const fromX = Object.values(xTopics).filter((topic) => topic.posts.length > 0).length;
  const fromBluesky = Object.values(bluesky).filter((topic) => topic.posts.length > 0).length;
  console.log(
    `social panel: ${written.posts} posts, ${written.likes} likes` +
      `${written.truncated ? ', page budget reached' : ''} (display only, weight 0)`,
  );
  console.log(
    `social topics: ${Object.keys(topics).length}/${specs.length} pages` +
      ` (x ${fromX}, bluesky ${fromBluesky})` +
      (day === null ? '' : ` (board ${day})`),
  );
}
