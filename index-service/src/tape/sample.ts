/**
 * Turns raw source rows into one window's sample.
 *
 * The vendor pages are not window counts. X returns twenty posts, Bluesky
 * returns up to a hundred, and either page can cover ten seconds or ten
 * minutes. This module makes the conversion explicit:
 *
 *   - only rows inside the window count;
 *   - retweets and promoted posts are dropped, because they are the cheapest
 *     thing to inflate;
 *   - a page that fills before the window ends is rate-extrapolated, capped at
 *     twenty times the observation so a ten-second burst cannot imply an
 *     arbitrarily large five-minute count;
 *   - effective count also drops when posts come from very few authors, so a
 *     bot storm with many posts and two accounts reads as a small sample.
 *
 * The result is deterministic for a fixed set of rows and a fixed clock.
 */

import type { TapeSource, TapeSourceSample } from './score.ts';

export interface TapePost {
  readonly id: string;
  readonly author: string;
  readonly authorId: string;
  readonly text: string;
  readonly createdAt: string;
  readonly likes: number;
  readonly reposts: number;
  readonly replies: number;
  readonly quotes: number;
  readonly isRetweet: boolean;
  readonly isPromoted: boolean;
}

export interface PostSampleInput {
  readonly source: TapeSource;
  readonly posts: readonly TapePost[];
  readonly now: Date;
  readonly windowSec: number;
  /** The vendor page size, used to tell a full page from a short one. */
  readonly pageSize: number;
  readonly matches: (post: TapePost) => boolean;
  readonly fetchedAt: Date;
}

const MAX_EXTRAPOLATION = 20;

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function ageSeconds(now: Date, fetchedAt: Date): number {
  return Math.max(0, round2((now.getTime() - fetchedAt.getTime()) / 1000));
}

/** Samples a post source into the window the scorer expects. */
export function samplePosts(input: PostSampleInput): TapeSourceSample {
  const end = input.now.getTime();
  const start = end - input.windowSec * 1000;
  const seen = new Set<string>();
  const kept: TapePost[] = [];

  for (const post of input.posts) {
    const at = Date.parse(post.createdAt);
    if (!Number.isFinite(at) || at < start || at > end) continue;
    if (post.isRetweet || post.isPromoted) continue;
    if (!input.matches(post)) continue;
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    kept.push(post);
  }

  const rawCount = kept.length;
  const authors = new Set(kept.map((post) => post.authorId || post.author)).size;
  const times = kept
    .map((post) => Date.parse(post.createdAt))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  const first = times[0];
  const last = times[times.length - 1];
  const spanSec =
    first === undefined || last === undefined ? 0 : round2((last - first) / 1000);
  const capped =
    rawCount >= input.pageSize && spanSec > 0 && spanSec < input.windowSec;
  const scale = capped
    ? clamp(input.windowSec / Math.max(spanSec, 1), 1, MAX_EXTRAPOLATION)
    : 1;
  const diverse = Math.min(rawCount, authors * 3);

  return {
    source: input.source,
    rawCount,
    effectiveCount: round2(diverse * scale),
    authors,
    spanSec,
    capped,
    error: null,
    ageSec: ageSeconds(input.now, input.fetchedAt),
  };
}

export interface WikipediaEdit {
  readonly user: string;
  readonly timestamp: string;
}

export interface EditSampleInput {
  readonly edits: readonly WikipediaEdit[];
  readonly now: Date;
  readonly windowSec: number;
  /** True when the API returned a continuation token. */
  readonly capped: boolean;
  readonly fetchedAt: Date;
}

/**
 * Samples Wikipedia recent changes.
 *
 * Edits are not extrapolated: the API can return the whole window, and a quiet
 * article with two edits in five minutes is a genuinely small sample. Bots and
 * minor edits are excluded by the query and again here.
 */
export function sampleEdits(input: EditSampleInput): TapeSourceSample {
  const end = input.now.getTime();
  const start = end - input.windowSec * 1000;
  const seen = new Set<string>();
  const kept: WikipediaEdit[] = [];

  for (const edit of input.edits) {
    const at = Date.parse(edit.timestamp);
    if (!Number.isFinite(at) || at < start || at > end) continue;
    const user = edit.user.trim();
    if (user === '' || /bot$/i.test(user)) continue;
    const key = `${user}\u0000${edit.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ user, timestamp: edit.timestamp });
  }

  const rawCount = kept.length;
  const authors = new Set(kept.map((edit) => edit.user)).size;
  const times = kept
    .map((edit) => Date.parse(edit.timestamp))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  const first = times[0];
  const last = times[times.length - 1];
  const spanSec =
    first === undefined || last === undefined ? 0 : round2((last - first) / 1000);

  return {
    source: 'wikipedia',
    rawCount,
    effectiveCount: Math.min(rawCount, authors * 3),
    authors,
    spanSec,
    capped: input.capped,
    error: null,
    ageSec: ageSeconds(input.now, input.fetchedAt),
  };
}
