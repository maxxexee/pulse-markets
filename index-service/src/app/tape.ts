/**
 * Reads the live tape's signed ticks from the JSONL file `pulse tape` writes.
 *
 * Only the tail is read: a watcher left running for a day produces tens of
 * megabytes, and the dashboard asks for this every few seconds. The last tick
 * per entity wins, so a partial write at the end of the file is ignored rather
 * than served as a market price.
 */

import { open } from 'node:fs/promises';
import type { Attestation } from '@pulse/index-core/attestation.ts';
import type { AttentionTick } from '../tape/tick.ts';

export const ATTENTION_TAPE_SCHEMA = 'pulse.attention-tape/1';

/** A tick older than this is not a live price. Four missed 45-second runs. */
export const TAPE_STALE_SEC = 180;

/** Enough for roughly a day of ticks without reading the whole file. */
const TAIL_BYTES = 4 * 1024 * 1024;

export interface TapeTickView {
  readonly tick: AttentionTick;
  readonly attestation: Attestation | null;
  readonly ageSec: number;
  readonly stale: boolean;
}

export interface TapeView {
  readonly schema: typeof ATTENTION_TAPE_SCHEMA;
  readonly checkedAt: string;
  readonly ticks: readonly TapeTickView[];
}

interface StoredTick {
  readonly tick: AttentionTick;
  readonly attestation: Attestation | null;
}

function isTick(value: unknown): value is StoredTick {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const tick = record['tick'];
  if (typeof tick !== 'object' || tick === null) return false;
  const fields = tick as Record<string, unknown>;
  return (
    fields['schema'] === 'pulse.attention-tick/1' &&
    typeof fields['entityId'] === 'string' &&
    typeof fields['at'] === 'string' &&
    Number.isFinite(fields['indexPrice'])
  );
}

function parseLine(line: string): StoredTick | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  return isTick(parsed) ? parsed : null;
}

async function readTail(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const length = stat.size - start;
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const text = buffer.toString('utf8');
    // A tail read can begin in the middle of a line. That fragment cannot be
    // parsed, so drop it before splitting. If the tail holds one huge line,
    // there is no complete record in it to serve.
    if (start === 0) return text;
    const firstBreak = text.indexOf('\n');
    return firstBreak === -1 ? '' : text.slice(firstBreak + 1);
  } finally {
    await handle.close();
  }
}

/**
 * One point in a price history. The price is the tick's index level, not a
 * dollar amount; `anchor` is the signed daily level it was priced against.
 */
export interface TapeHistoryPoint {
  readonly at: string;
  readonly indexPrice: number;
  readonly score: number;
  readonly anchor: number | null;
  readonly status: string;
}

export interface TapeHistory {
  readonly schema: 'pulse.attention-tape-history/1';
  readonly entityId: string;
  readonly checkedAt: string;
  readonly points: readonly TapeHistoryPoint[];
}

/**
 * The newest tick per entity, with its signature and freshness.
 *
 * A missing file is an empty view, not an error: the index is still valid
 * before the tape has run. The caller decides whether an empty view is a
 * failure for the page it is serving.
 */
export async function readTapeTicks(
  path: string,
  now: Date = new Date(),
): Promise<TapeView> {
  const text = await readTail(path);
  const latest = new Map<string, StoredTick>();
  if (text !== null) {
    for (const line of text.split('\n')) {
      const stored = parseLine(line);
      if (stored === null) continue;
      const current = latest.get(stored.tick.entityId);
      if (current === undefined || stored.tick.at > current.tick.at) {
        latest.set(stored.tick.entityId, stored);
      }
    }
  }
  const ticks = [...latest.values()]
    .sort((a, b) => a.tick.entityId.localeCompare(b.tick.entityId))
    .map((stored): TapeTickView => {
      const ageSec = Math.max(0, Math.round((now.getTime() - Date.parse(stored.tick.at)) / 1000));
      return {
        tick: stored.tick,
        attestation: stored.attestation,
        ageSec,
        stale: ageSec > TAPE_STALE_SEC,
      };
    });
  return {
    schema: ATTENTION_TAPE_SCHEMA,
    checkedAt: now.toISOString(),
    ticks,
  };
}

/**
 * The recent ticks for one entity, oldest first, capped at `limit`.
 *
 * This is the series the position chart draws. Duplicate timestamps are
 * collapsed so a retried round cannot zig-zag the line, and the tail read
 * means a day-long tape is never loaded whole.
 */
export async function readTapeHistory(
  path: string,
  entityId: string,
  limit = 240,
  now: Date = new Date(),
): Promise<TapeHistory> {
  const text = await readTail(path);
  const byTime = new Map<string, StoredTick>();
  if (text !== null) {
    for (const line of text.split('\n')) {
      const stored = parseLine(line);
      if (stored === null || stored.tick.entityId !== entityId) continue;
      byTime.set(stored.tick.at, stored);
    }
  }
  const points = [...byTime.values()]
    .sort((a, b) => a.tick.at.localeCompare(b.tick.at))
    .slice(-Math.max(1, limit))
    .map((stored): TapeHistoryPoint => ({
      at: stored.tick.at,
      indexPrice: stored.tick.indexPrice,
      score: stored.tick.score,
      anchor: stored.tick.anchor === undefined ? null : stored.tick.anchor.score * 2,
      status: stored.tick.status,
    }));
  return {
    schema: 'pulse.attention-tape-history/1',
    entityId,
    checkedAt: now.toISOString(),
    points,
  };
}
