/**
 * The Neon-hosted attention tape.
 *
 * The watcher runs once per isolate and appends signed ticks to /tmp. The
 * handler serves the same shape the published tape uses, so the dashboard can
 * point `PULSE_TAPE_URL` at this function when the Mac is off. A cold isolate
 * seeds from the site's last published tape, which keeps the first request
 * useful instead of returning an empty board while the first pass warms up.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readTapeHistory, readTapeTicks } from '../app/tape.ts';
import { runTape } from '../cli/tape-command.ts';
import type { CliValues } from '../cli/args.ts';

const ROOT = '/tmp/pulse-tape';
const OUT = `${ROOT}/tape.jsonl`;
const DATA = `${ROOT}/data`;
const SNAPSHOTS = `${ROOT}/snapshots`;
const KEY = `${ROOT}/index-signer.pem`;
const X_SESSION = `${ROOT}/x-session.json`;
const STATIC_TAPE = 'https://pulsemarkets.tech/api/tape/latest';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Cache-Control': 'no-store',
};

interface SeedTick {
  readonly tick?: unknown;
  readonly attestation?: unknown;
}

interface TapeBody {
  readonly ticks?: readonly SeedTick[];
}

async function writeIf(path: string, value: string | undefined): Promise<void> {
  if (value === undefined || value === '') return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value, { mode: 0o600 });
}

async function seedTape(): Promise<void> {
  try {
    const response = await fetch(STATIC_TAPE);
    if (!response.ok) return;
    const body = (await response.json()) as TapeBody;
    const lines = (body.ticks ?? [])
      .filter((entry) => entry.tick !== undefined)
      .map((entry) => JSON.stringify({ tick: entry.tick, attestation: entry.attestation ?? null }))
      .join('\n');
    if (lines !== '') await writeFile(OUT, `${lines}\n`, { mode: 0o600 });
  } catch (error) {
    console.error('tape seed failed', error);
  }
}

let started: Promise<void> | null = null;

async function prepare(): Promise<void> {
  await mkdir(DATA, { recursive: true });
  await mkdir(`${SNAPSHOTS}/perp-anchors`, { recursive: true });
  await writeIf(KEY, process.env.PULSE_INDEX_SIGNER_PEM);
  await writeIf(`${SNAPSHOTS}/perp-anchors/latest.json`, process.env.PULSE_PERP_ANCHOR_JSON);
  await writeIf(X_SESSION, process.env.PULSE_X_SESSION);
  await seedTape();
}

async function start(): Promise<void> {
  await prepare();
  void (async () => {
    for (;;) {
      try {
        await runTape({ watch: true, out: OUT, interval: '50' } as CliValues);
      } catch (error) {
        console.error('tape watcher stopped', error);
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  })();
}

function ensureStarted(): Promise<void> {
  started ??= start();
  return started;
}

/** Percent-decodes a path segment, or '' when the escape is malformed. */
function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    await ensureStarted();
    const url = new URL(request.url);
    // The dashboard asks for /history/<entity>; a direct call can use
    // /history?entity=<entity>. Accept both so the price chart reads live ticks.
    const historyPath = /\/history(?:\/(.*))?$/.exec(url.pathname);
    if (historyPath !== null) {
      const fromPath = decodeSegment(historyPath[1] ?? '');
      const entityId = fromPath || (url.searchParams.get('entity') ?? 'trump');
      const requested = Number(url.searchParams.get('limit') ?? '240');
      const limit = Number.isFinite(requested) ? Math.min(500, Math.max(1, requested)) : 240;
      const history = await readTapeHistory(OUT, entityId, limit);
      return new Response(JSON.stringify(history), {
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }
    const view = await readTapeTicks(OUT);
    return new Response(JSON.stringify(view), {
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  },
};
