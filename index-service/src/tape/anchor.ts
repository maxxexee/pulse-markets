/**
 * The signed daily level the tape hangs its price on.
 *
 * The tape alone is a five minute cross-section of mentions from sources the
 * index deliberately refuses to settle on: cheap to inflate, and not
 * re-derivable by a stranger. The anchor is the opposite, a signed daily score
 * that anyone can rebuild from the public URLs named in the snapshot.
 *
 * A tick therefore prices `anchor * (1 + band * tilt)`. Social and forum data
 * can move the mark only inside that band, and a window where nothing clears
 * its floor leaves the tick exactly on the anchor rather than frozen at the
 * last reading. That is the difference between a market about attention and a
 * market about when the watcher process last restarted.
 *
 * Staleness is measured from the data, not from the file. An epoch for day D
 * holds observations up to D+1T00:00Z, so that instant is the newest thing in
 * it. A rerun can refresh `generatedAt` without adding a single new
 * observation, which is why the file timestamp is the wrong clock.
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyAttestation, type Attestation } from '@pulse/index-core/attestation.ts';
import { canonicalJson, type IndexSnapshot } from '@pulse/index-core/snapshot.ts';

/** One missed daily publish is tolerated. Two pause new risk. */
export const ANCHOR_MAX_AGE_HOURS = 48;

/** Below this the local snapshot is current enough to skip the network. */
const LOCAL_PREFERENCE_HOURS = 24;

const REMOTE_TIMEOUT_MS = 4_000;
const REMOTE_CACHE_MS = 10 * 60 * 1_000;
const DEFAULT_INDEX_URL = 'https://pulsemarkets.tech/api/index/latest';

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;

export interface AnchorReading {
  readonly day: string;
  readonly score: number;
  readonly ageHours: number;
  readonly stale: boolean;
  /** How many signal scores went into the level. Zero means unusable. */
  readonly signals: number;
  readonly source: 'local' | 'remote';
  /** Publisher of the snapshot this level came from, as claimed by its attestation. */
  readonly signer: string | null;
}

/** A snapshot plus where it came from, shared by every entity in one cycle. */
export interface AnchorSnapshot {
  readonly snapshot: IndexSnapshot;
  readonly source: 'local' | 'remote';
  readonly signer: string | null;
}

interface SnapshotFile {
  readonly snapshot?: IndexSnapshot;
  readonly attestation?: Attestation;
}

const remoteCache = new Map<string, { readonly at: number; readonly value: AnchorSnapshot | null }>();

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Hours since the newest observation inside an epoch, or null for a bad day. */
export function dataAgeHours(epochDay: string, now: Date): number | null {
  const start = Date.parse(`${epochDay}T00:00:00Z`);
  if (!Number.isFinite(start)) return null;
  return (now.getTime() - (start + 86_400_000)) / 3_600_000;
}

/**
 * The level for one entity under the weights the snapshot published.
 *
 * Weights come from the embedded definition rather than from this file, so a
 * level computed today is comparable with one computed under an older
 * definition only when the digest matches.
 */
export function anchorFor(
  source: AnchorSnapshot,
  entityId: string,
  now: Date,
): AnchorReading | null {
  const ageHours = dataAgeHours(source.snapshot.epochDay, now);
  if (ageHours === null) return null;
  const weights = new Map(source.snapshot.definition.signals.map((signal) => [signal.id, signal.weight]));
  let weighted = 0;
  let total = 0;
  let signals = 0;
  for (const series of source.snapshot.series) {
    const weight = weights.get(series.id) ?? 0;
    if (weight <= 0) continue;
    const entity = series.entities.find((entry) => entry.entityId === entityId);
    if (entity === undefined || entity.status !== 'scored') continue;
    weighted += entity.score * weight;
    total += weight;
    signals += 1;
  }
  if (total <= 0) return null;
  return {
    day: source.snapshot.epochDay,
    score: round2(weighted / total),
    ageHours: round2(ageHours),
    stale: ageHours > ANCHOR_MAX_AGE_HOURS,
    signals,
    source: source.source,
    signer: source.signer,
  };
}

/**
 * Merges two signed anchor sources into one reading for a mixed basket.
 *
 * The index snapshot and the perp snapshot publish different entity sets under
 * the same pageview signal. Concatenating their series lets one `anchorFor`
 * call price both, while the older epoch day keeps the freshness check honest.
 * The entity sets are disjoint, so no entity is double counted.
 */
export function combineAnchorSnapshots(
  primary: AnchorSnapshot | null,
  secondary: AnchorSnapshot | null,
): AnchorSnapshot | null {
  if (primary === null) return secondary;
  if (secondary === null) return primary;
  const epochDay =
    primary.snapshot.epochDay <= secondary.snapshot.epochDay
      ? primary.snapshot.epochDay
      : secondary.snapshot.epochDay;
  return {
    snapshot: {
      ...primary.snapshot,
      epochDay,
      series: [...primary.snapshot.series, ...secondary.snapshot.series],
    },
    source: primary.source,
    signer: primary.signer,
  };
}

async function readLocal(dir: string): Promise<AnchorSnapshot | null> {
  let name = 'latest.json';
  try {
    await readFile(join(dir, name), 'utf8');
  } catch {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return null;
    }
    const newest = names.filter((entry) => DAY_FILE.test(entry)).sort().at(-1);
    if (newest === undefined) return null;
    name = newest;
  }
  try {
    const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as SnapshotFile;
    const snapshot = parsed.snapshot;
    if (snapshot === undefined) return null;
    return { snapshot, source: 'local', signer: parsed.attestation?.publicKey ?? null };
  } catch {
    return null;
  }
}

/**
 * The live snapshot, when the local copy is behind.
 *
 * The signature is checked against the key the payload itself carries, which
 * proves the bytes were not altered in transit. It does not prove which key
 * published them; that needs a pinned signer and is why the reading records the
 * signer it saw rather than vouching for it.
 */
async function readRemote(
  url: string,
  now: Date,
  fetchImpl: typeof fetch | undefined,
): Promise<AnchorSnapshot | null> {
  const cached = remoteCache.get(url);
  if (cached !== undefined && now.getTime() - cached.at < REMOTE_CACHE_MS) {
    return cached.value;
  }
  let value: AnchorSnapshot | null = null;
  try {
    const response = await (fetchImpl ?? fetch)(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
    if (response.ok) {
      const parsed = JSON.parse(await response.text()) as SnapshotFile;
      const snapshot = parsed.snapshot;
      const attestation = parsed.attestation;
      if (snapshot !== undefined && attestation !== undefined) {
        const payload = Buffer.from(canonicalJson(snapshot), 'utf8');
        if (verifyAttestation(payload, attestation)) {
          value = { snapshot, source: 'remote', signer: attestation.publicKey };
        }
      }
    }
  } catch {
    value = null;
  }
  remoteCache.set(url, { at: now.getTime(), value });
  return value;
}

/** The freshest snapshot available: local files first, the live index when behind. */
export async function readAnchorSnapshot(options: {
  readonly snapshotsDir: string;
  readonly now?: Date;
  /** Null skips the network, which is what tests and offline runs want. */
  readonly indexUrl?: string | null;
  readonly fetchImpl?: typeof fetch;
}): Promise<AnchorSnapshot | null> {
  const now = options.now ?? new Date();
  const local = await readLocal(options.snapshotsDir);
  const localAge = local === null ? null : dataAgeHours(local.snapshot.epochDay, now);
  if (localAge !== null && localAge <= LOCAL_PREFERENCE_HOURS) return local;

  const url = options.indexUrl === undefined ? DEFAULT_INDEX_URL : options.indexUrl;
  if (url === null) return local;
  const remote = await readRemote(url, now, options.fetchImpl);
  if (remote === null) return local;
  if (local === null) return remote;
  const remoteAge = dataAgeHours(remote.snapshot.epochDay, now);
  if (remoteAge === null) return local;
  if (localAge === null) return remote;
  return remoteAge < localAge ? remote : local;
}
