/**
 * The signed tape tick.
 *
 * The tick carries the score, the per-source diagnostics, and the policy that
 * produced it. The attestation covers the canonical tick, so a reader can
 * recompute the hash and verify the publisher without trusting the transport.
 */

import { signPayload, type Attestation, type Signer } from '@pulse/index-core/attestation.ts';
import { canonicalJson, sha256Hex } from '@pulse/index-core/snapshot.ts';
import { TAPE_CONFIG, type TapeConfig, type TapeScore } from './score.ts';

export const ATTENTION_TICK_SCHEMA = 'pulse.attention-tick/1';

/**
 * The signed daily level the tick priced against.
 *
 * `score` here is the anchor itself, not the tick's score. `tilt` is the tape's
 * bounded contribution in [-1, 1], and `band` is the share of the anchor it can
 * move, so a reader can recompute the price from the two numbers.
 */
export interface TickAnchor {
  readonly day: string;
  readonly score: number;
  readonly ageHours: number;
  readonly stale: boolean;
  readonly tilt: number;
  readonly band: number;
  readonly signals: number;
  readonly source: 'local' | 'remote';
  readonly signer: string | null;
}

/** The hourly news reading behind a tick, with its own baseline. */
export interface TickNews {
  readonly count: number;
  readonly baseline: number;
  readonly z: number;
  readonly tilt: number | null;
  readonly status: string;
  readonly hour: string;
  readonly samples: number;
  readonly error: string | null;
}

/** The slow Monid social reading behind a tick, with its own baseline. */
export interface TickSocial {
  readonly count: number;
  readonly baseline: number;
  readonly ratio: number | null;
  readonly tilt: number | null;
  readonly status: string;
  readonly fetchedAt: string | null;
  readonly ageHours: number;
  readonly points: number;
  readonly error: string | null;
}

/** The weekly search-interest reading behind a tick, with its own baseline. */
export interface TickTrends {
  /** Mean relative interest over the last day of the series. */
  readonly recent: number;
  readonly baseline: number;
  readonly ratio: number | null;
  readonly tilt: number | null;
  readonly status: string;
  readonly fetchedAt: string | null;
  readonly ageHours: number;
  readonly points: number;
  readonly error: string | null;
}

export interface AttentionTick {
  readonly schema: typeof ATTENTION_TICK_SCHEMA;
  readonly entityId: string;
  readonly label: string;
  readonly at: string;
  readonly windowSec: number;
  readonly indexPrice: number;
  /** The priced score: the anchor adjusted by the tilt, or the tape score when unanchored. */
  readonly score: number;
  /** Anchor details, absent only when no signed snapshot was readable. */
  readonly anchor?: TickAnchor;
  /** Hourly article count, absent when the news tape is not wired in. */
  readonly news?: TickNews;
  /** Weekly search interest, absent when the trends tape is not wired in. */
  readonly trends?: TickTrends;
  /** Slow Monid social reading, absent when the key is not set. */
  readonly social?: TickSocial;
  readonly rawScore: number;
  readonly previousScore: number | null;
  readonly delta: number;
  readonly status: TapeScore['status'];
  readonly divergence: number;
  readonly clamped: boolean;
  readonly effectiveCount: number;
  readonly effectiveAuthors: number;
  readonly sources: TapeScore['sources'];
  readonly policy: TapeConfig;
  readonly policyHash: string;
}

export interface SignedAttentionTick {
  readonly tick: AttentionTick;
  readonly attestation: Attestation | null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function buildTick(input: {
  readonly entityId: string;
  readonly label: string;
  readonly at: Date;
  readonly score: TapeScore;
  readonly config?: TapeConfig;
  readonly signer?: Signer | null;
  /** The anchor-adjusted score, when an anchor was available. */
  readonly priced?: number;
  readonly anchor?: TickAnchor;
  readonly news?: TickNews;
  readonly trends?: TickTrends;
  readonly social?: TickSocial;
}): SignedAttentionTick {
  const config = input.config ?? TAPE_CONFIG;
  const score = input.priced ?? input.score.score;
  const tick: AttentionTick = {
    schema: ATTENTION_TICK_SCHEMA,
    entityId: input.entityId,
    label: input.label,
    at: input.at.toISOString(),
    windowSec: config.windowSec,
    indexPrice: round2(score * 2),
    score,
    ...(input.anchor === undefined ? {} : { anchor: input.anchor }),
    ...(input.news === undefined ? {} : { news: input.news }),
    ...(input.trends === undefined ? {} : { trends: input.trends }),
    ...(input.social === undefined ? {} : { social: input.social }),
    rawScore: input.score.rawScore,
    previousScore: input.score.previousScore,
    delta: input.score.delta,
    status: input.score.status,
    divergence: input.score.divergence,
    clamped: input.score.clamped,
    effectiveCount: input.score.effectiveCount,
    effectiveAuthors: input.score.effectiveAuthors,
    sources: input.score.sources,
    policy: config,
    policyHash: sha256Hex(canonicalJson(config)),
  };
  const signer = input.signer ?? null;
  return {
    tick,
    attestation:
      signer === null
        ? null
        : signPayload(Buffer.from(canonicalJson(tick), 'utf8'), signer),
  };
}
