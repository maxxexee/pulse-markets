import { isValidDay } from './dates.ts';
import { storyKey } from './discovery.ts';

/**
 * Creation rules for a pulse, keyed on the Wikipedia article it measures.
 *
 * A pulse settles against one article's pageview momentum on one signed epoch,
 * so the article title is its identity. The same page arrives three ways: a URL
 * a creator pasted, an underscored title from a signed board, and a spaced label
 * in the vault registry. All three have to reduce to one key, otherwise the same
 * market can be opened twice under different spellings.
 *
 * The rules are pure so the dashboard can answer before it prints a command and
 * the resolver can answer again before it sends a transaction. Every rejection
 * is reported rather than the first, so a creator fixes the form once.
 */

/** Article path of a Wikipedia URL, with any query or fragment left out. */
const WIKI_PATH = /\/wiki\/([^?#]+)/u;

/** Any other absolute URL names a page this market cannot measure. */
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//iu;

/** Namespaces and control characters never appear in a measured title. */
const UNMEASURABLE = /[:\u0000-\u001f\u007f]/u;

/** MediaWiki's limit, a cheap upper bound before anything else looks at it. */
const MAX_TITLE_LENGTH = 255;

export type PulseRejectionKind =
  | 'invalid-article'
  | 'invalid-day'
  | 'day-closed'
  | 'basket-member'
  | 'not-published'
  | 'duplicate-pulse'
  | 'same-story';

export interface PulseRejection {
  readonly kind: PulseRejectionKind;
  readonly message: string;
}

/** A pulse that already exists, from the vault registry or a published spec. */
export interface PulseClaim {
  /** Article title when the source carries one, a display label otherwise. */
  readonly article?: string;
  readonly topic: string;
  readonly epochDay: string;
}

export interface PulseCreationInput {
  readonly article: string;
  readonly epochDay: string;
  /** Wikipedia titles of the index constituents. */
  readonly basket: readonly string[];
  /** Wikipedia titles that appear on at least one signed board. */
  readonly published: readonly string[];
  /** Newest day with a signed board; a pulse settling on or before it is decided. */
  readonly latestBoardDay: string;
  readonly taken: readonly PulseClaim[];
}

export type PulseCreationResult =
  | {
      readonly ok: true;
      /** Canonical title, underscores and all. */
      readonly article: string;
      readonly articleId: string;
      readonly storyKey: string;
    }
  | {
      readonly ok: false;
      readonly articleId: string;
      readonly rejections: readonly PulseRejection[];
    };

/**
 * Splits a title into the form the signed boards record.
 *
 * Returns null when the input cannot name an article. A URL is accepted only
 * when it carries an article path, so a link to the main page is rejected
 * instead of being measured as "Main_Page".
 */
function normalizeTitle(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const title = decoded
    .replace(/\s+/gu, '_')
    .replace(/_+/gu, '_')
    .replace(/^_+|_+$/gu, '');
  if (title === '' || title.length > MAX_TITLE_LENGTH || UNMEASURABLE.test(title)) {
    return null;
  }
  return title.slice(0, 1).toUpperCase() + title.slice(1);
}

/** Wikipedia title from a pasted URL, an underscored title or a display label. */
export function parseArticleTitle(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const path = WIKI_PATH.exec(trimmed);
  if (path?.[1] !== undefined) {
    return normalizeTitle(path[1]);
  }
  if (ABSOLUTE_URL.test(trimmed)) return null;
  return normalizeTitle(trimmed.split(/[?#]/u)[0] ?? trimmed);
}

/** Stable identity of a pulse: the article title, never the display label. */
export function articleId(value: string): string | null {
  const title = parseArticleTitle(value);
  return title === null ? null : `wiki:${title}`;
}

interface ExistingPulse {
  readonly id: string;
  readonly label: string;
  readonly epochDay: string;
  readonly story: string;
}

function toPulse(claim: PulseClaim): ExistingPulse | null {
  const title = parseArticleTitle(claim.article ?? claim.topic);
  if (title === null) return null;
  return {
    id: `wiki:${title}`,
    label: title.replaceAll('_', ' '),
    epochDay: claim.epochDay,
    story: storyKey(title),
  };
}

function knownIds(values: readonly string[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const value of values) {
    const id = articleId(value);
    if (id !== null) ids.add(id);
  }
  return ids;
}

/**
 * A settle day at or before the newest signed board is already decided, so the
 * pulse could never trade. Creation is refused rather than offering a market
 * whose outcome is already published. Requires a valid day, and stays silent
 * when the board day is unknown.
 */
function closedDayRejection(epochDay: string, latestBoardDay: string): PulseRejection | null {
  if (!isValidDay(epochDay) || !isValidDay(latestBoardDay)) return null;
  if (epochDay > latestBoardDay) return null;
  return {
    kind: 'day-closed',
    message: `${epochDay} is already signed, so that pulse could not trade. Pick a day after ${latestBoardDay}.`,
  };
}

/** Rejections that follow from what the index and the boards already cover. */
function coverageRejections(input: PulseCreationInput, id: string, label: string): PulseRejection[] {
  const rejections: PulseRejection[] = [];
  if (knownIds(input.basket).has(id)) {
    rejections.push({
      kind: 'basket-member',
      message: `${label} is an index constituent, so the index already measures it. Open a threshold market on the index instead.`,
    });
  }
  if (!knownIds(input.published).has(id)) {
    rejections.push({
      kind: 'not-published',
      message: `${label} has not appeared on a signed discovery board, so a pulse on it could not settle.`,
    });
  }
  return rejections;
}

/** Rejections that follow from a pulse already open on that day. */
function collisionRejections(
  input: PulseCreationInput,
  id: string,
  title: string,
  label: string,
): PulseRejection[] {
  const sameDay = input.taken
    .map(toPulse)
    .filter((pulse): pulse is ExistingPulse => pulse !== null)
    .filter((pulse) => pulse.epochDay === input.epochDay);
  if (sameDay.some((pulse) => pulse.id === id)) {
    return [
      { kind: 'duplicate-pulse', message: `A pulse on ${label} for ${input.epochDay} already exists.` },
    ];
  }
  const story = storyKey(title);
  const crowded = sameDay.find((pulse) => pulse.story === story);
  if (crowded === undefined) return [];
  return [
    {
      kind: 'same-story',
      message: `${crowded.label} already has a pulse for ${input.epochDay}, and ${label} is the same story to a reader.`,
    },
  ];
}

/**
 * Checks whether a pulse can be created for an article on an epoch day.
 *
 * Passes only when the article is measurable, is not an index constituent, has
 * been published on a signed board, and no pulse on it (or on the same story)
 * is already open for that day.
 */
export function checkPulseCreation(input: PulseCreationInput): PulseCreationResult {
  // The same function runs in the browser, where a caller can hand over a field
  // that was never filled in. Missing input is a rejection, not a crash.
  const article = typeof input.article === 'string' ? input.article : '';
  const epochDay = typeof input.epochDay === 'string' ? input.epochDay : '';
  const latestBoardDay = typeof input.latestBoardDay === 'string' ? input.latestBoardDay : '';
  const checked: PulseCreationInput = { ...input, article, epochDay, latestBoardDay };
  const title = parseArticleTitle(article);
  const articleIdValue = `wiki:${title ?? article.trim()}`;
  const rejections: PulseRejection[] = [];
  if (title === null) {
    rejections.push({
      kind: 'invalid-article',
      message: `Not a Wikipedia article: ${article.trim() || 'empty input'}. Paste a title or an article URL.`,
    });
  }
  if (!isValidDay(epochDay)) {
    rejections.push({
      kind: 'invalid-day',
      message: `Settle day must be YYYY-MM-DD, got ${epochDay.trim() || 'nothing'}.`,
    });
  }
  const closed = closedDayRejection(epochDay, latestBoardDay);
  if (closed !== null) rejections.push(closed);
  if (title === null) {
    return { ok: false, articleId: articleIdValue, rejections };
  }
  const label = title.replaceAll('_', ' ');
  rejections.push(
    ...coverageRejections(checked, articleIdValue, label),
    ...collisionRejections(checked, articleIdValue, title, label),
  );
  if (rejections.length > 0) {
    return { ok: false, articleId: articleIdValue, rejections };
  }
  return { ok: true, article: title, articleId: articleIdValue, storyKey: storyKey(title) };
}
