/**
 * How far live data can move the mark away from the signed daily level.
 *
 * The band is the whole point: news and social counts are cheap to push and, on
 * this basket, sampled from a page of twenty to a hundred rows. They are
 * allowed to say "today feels louder than yesterday", never to price the level
 * on their own. A quiet window contributes nothing, so the price sits exactly
 * on the anchor instead of inheriting the last reading.
 *
 * The weights follow how quickly each source can be trusted. News is the fast
 * detector: somebody published in the last hour, which is hard to fake at
 * scale and cheap to read. Search interest is the slow confirmation, a week of
 * points against its own baseline. The social tape is a cross-section, useful
 * for who is loudest inside one window and easy to inflate, so it carries the
 * smallest share.
 */

import type { AnchorReading } from './anchor.ts';

/** Share of the anchor a full tilt can move, up or down. */
export const TAPE_TILT_BAND = 0.1;

/**
 * The band for perp-only names, where the tape is the market.
 *
 * The seven index names keep the narrow 10% band because their level is the
 * product. The perps need intraday movement to trade at all, so the 45-second
 * tape can move them by half the anchor in either direction and the signed
 * daily level acts as the guardrail rather than the price.
 */
export const PERP_TILT_BAND = 0.5;

const NEWS_WEIGHT = 0.5;
const TRENDS_WEIGHT = 0.2;
const TAPE_WEIGHT = 0.3;
/** Slowest, paid and least verifiable, so it gets the smallest share. */
const SOCIAL_WEIGHT = 0.15;

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The tape's own reading as a tilt, or null when it has nothing to say.
 *
 * `scoreTape` produces a 0 to 100 score centred on 50, so the mapping is the
 * score's distance from neutral over its full half-range.
 */
export function tapeTilt(score: number, hasSignal: boolean): number | null {
  if (!hasSignal) return null;
  return round2(clamp((score - 50) / 50, -1, 1));
}

/**
 * Weighted mean of the tilts that spoke.
 *
 * A missing supplier is left out rather than counted as zero. Counting it as
 * zero would drag the price back to the anchor whenever a source failed, which
 * is a different statement from "this source did not clear its floor".
 */
export function combineTilt(parts: {
  readonly news: number | null;
  readonly trends: number | null;
  readonly tape: number | null;
  readonly social?: number | null;
}): number {
  let weighted = 0;
  let total = 0;
  if (parts.news !== null) {
    weighted += parts.news * NEWS_WEIGHT;
    total += NEWS_WEIGHT;
  }
  if (parts.trends !== null) {
    weighted += parts.trends * TRENDS_WEIGHT;
    total += TRENDS_WEIGHT;
  }
  if (parts.tape !== null) {
    weighted += parts.tape * TAPE_WEIGHT;
    total += TAPE_WEIGHT;
  }
  if (parts.social !== null && parts.social !== undefined) {
    weighted += parts.social * SOCIAL_WEIGHT;
    total += SOCIAL_WEIGHT;
  }
  if (total === 0) return 0;
  return round2(clamp(weighted / total, -1, 1));
}

/** The tick's price: the signed level moved by at most one band. */
export function pricedScore(
  reading: AnchorReading,
  tilt: number,
  band: number = TAPE_TILT_BAND,
): number {
  const bounded = clamp(tilt, -1, 1);
  return round2(clamp(reading.score * (1 + band * bounded), 0, 100));
}
