import { signPayload, verifyAttestation, type Attestation, type Signer } from './attestation.ts';
import { canonicalJson, sha256Hex } from './snapshot.ts';
import type { DiscoverySettings } from './discovery.ts';

/**
 * A signed record of one day's discovered topics.
 *
 * Discovery is otherwise display data. This document is what makes a trending
 * topic settleable: the measured numbers, the thresholds they were measured
 * under, and the source URLs are fixed and signed together.
 */
export const TREND_EPOCH_SCHEMA = 'pulse-trends/1';

/** Definition id for the discovery rules a trend market settles under. */
export const TREND_DEFINITION_ID = 'discovery-v1';

/**
 * What the first chained epoch points at.
 *
 * A published day either commits to its predecessor's payload hash or says it
 * is the start of the chain. There is no third state, so a day cannot be
 * inserted into the middle of the record later without breaking a link.
 */
export const GENESIS_DIGEST = 'genesis';

export interface TrendSource {
  /** Public URL the measurement was read from. */
  readonly url: string;
  readonly retrievedAt: string;
  readonly payloadSha256: string;
}

/**
 * The published index day this epoch commits to.
 *
 * The registry keeps one anchored document per day and what it anchors is this
 * epoch, so a commitment here puts the index snapshot's payload hash inside the
 * signed, anchored document. That covers the index level a market settles on
 * with the same onchain receipt, without a second account per day or a program
 * upgrade.
 */
export interface IndexCommitment {
  /** Day of the index snapshot being committed to. */
  readonly epochDay: string;
  /** Payload hash from the snapshot's own attestation. */
  readonly payloadSha256: string;
  /** The key that signed that snapshot. */
  readonly signer: string;
}

export interface TrendEntry {
  readonly article: string;
  readonly topic: string;
  /** Views on the epoch day. */
  readonly views: number;
  /** Mean daily views over the baseline window. */
  readonly baseline: number;
  readonly baselineDays: number;
  /** Percent change from baseline, one decimal. */
  readonly momentum: number;
  /** Present when the topic came in through the X trend list. */
  readonly via?: 'x';
  readonly sources: readonly TrendSource[];
}

export interface TrendEpoch {
  readonly schema: typeof TREND_EPOCH_SCHEMA;
  readonly epochDay: string;
  readonly generatedAt: string;
  readonly method: 'wikipedia-top-v1';
  readonly definitionId: typeof TREND_DEFINITION_ID;
  /** Hex digest of the method and settings, so the terms are pinned. */
  readonly definitionSha256: string;
  readonly settings: DiscoverySettings;
  readonly entries: readonly TrendEntry[];
  /**
   * The index day this epoch commits to. Added 2026-12-07, additive: epochs
   * signed before it carry no field and still verify, they just do not cover an
   * index snapshot.
   */
  readonly index?: IndexCommitment;
  /**
   * Payload hash of the most recent earlier epoch, or `genesis` for the first
   * chained day. Added 2026-11-19, additive: epochs signed before chaining
   * carry no field and still verify on their own, they just cannot prove order.
   */
  readonly prevDigest?: string;
}

export interface SignedTrendEpoch {
  readonly trends: TrendEpoch;
  readonly attestation: Attestation;
}

/**
 * Terms digest for a trend epoch.
 *
 * The method and settings are the rule that decides which topics appear at all,
 * so a market that pins this digest cannot be settled under looser thresholds.
 */
export function trendDefinitionDigest(
  method: TrendEpoch['method'],
  settings: DiscoverySettings,
): string {
  return sha256Hex(canonicalJson({ schema: TREND_EPOCH_SCHEMA, method, settings }));
}

export function trendSigningPayload(epoch: TrendEpoch): Buffer {
  return Buffer.from(canonicalJson(epoch), 'utf8');
}

export function signTrendEpoch(epoch: TrendEpoch, signer: Signer): SignedTrendEpoch {
  return { trends: epoch, attestation: signPayload(trendSigningPayload(epoch), signer) };
}

/**
 * Checks the signature and that the embedded terms match the digest.
 *
 * Both are required: a valid signature over a document whose digest does not
 * match its own settings would let the publisher change thresholds after the
 * fact while keeping the same market identity.
 */
export function verifySignedTrendEpoch(signed: SignedTrendEpoch): boolean {
  const epoch = signed.trends;
  if (epoch.schema !== TREND_EPOCH_SCHEMA) {
    return false;
  }
  if (epoch.definitionId !== TREND_DEFINITION_ID) {
    return false;
  }
  if (trendDefinitionDigest(epoch.method, epoch.settings) !== epoch.definitionSha256) {
    return false;
  }
  // The signature already covers the commitment, so this only rejects a
  // commitment that is malformed rather than one that is wrong.
  const commitment = epoch.index;
  if (commitment !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(commitment.epochDay)) return false;
    if (!/^[0-9a-f]{64}$/.test(commitment.payloadSha256)) return false;
    if (commitment.signer === '') return false;
  }
  return verifyAttestation(trendSigningPayload(epoch), signed.attestation);
}
