import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dashboardData } from '../src/app/dashboard-data.ts';

const SNAPSHOT = {
  schema: 'pulse.index.snapshot/4',
  epochDay: '2026-12-01',
  definitionId: 'pulse-attention-v6',
  index: { score: 58.99 },
  series: [],
};

const SIGNER = 'BDFyypNLd5eGdxSjtCUGasgjZm1MFU6WBAbpt1c6ncmc';

const INDEX_SPEC = {
  kind: 'index-threshold',
  id: 'a'.repeat(64),
  epochDay: '2026-12-01',
  definitionId: 'pulse-attention-v6',
  threshold: 55,
  comparison: 'above',
  minConfidence: 0.9,
};

const TREND_SPEC = {
  kind: 'trend-momentum',
  id: 'b'.repeat(64),
  epochDay: '2026-12-01',
  definitionId: 'discovery-v1',
  threshold: 300,
  comparison: 'above',
  minViews: 20000,
  minBaselineDays: 3,
};

/** Every market the generated script publishes, as the dashboard's own array. */
async function publishedMarkets(body: string): Promise<readonly { spec: { kind?: string } }[]> {
  const line = body.split('\n').find((row) => row.startsWith('window.PULSE_MARKETS = '));
  assert.ok(line !== undefined, 'the script carries no market array');
  const json = line.slice('window.PULSE_MARKETS = '.length).replace(/;$/, '');
  return JSON.parse(json) as readonly { spec: { kind?: string } }[];
}

async function withDirs(run: (dirs: { snapshotsDir: string; marketsDir: string; imagesDir: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'pulse-dashboard-'));
  const snapshotsDir = join(root, 'snapshots');
  const marketsDir = join(root, 'markets');
  const imagesDir = join(root, 'images');
  await mkdir(snapshotsDir, { recursive: true });
  await mkdir(marketsDir, { recursive: true });
  try {
    await writeFile(join(snapshotsDir, '2026-12-01.json'), JSON.stringify({ snapshot: SNAPSHOT }));
    await writeFile(
      join(snapshotsDir, 'latest.json'),
      JSON.stringify({ snapshot: SNAPSHOT, attestation: { publicKey: SIGNER } }),
    );
    await writeFile(join(marketsDir, 'attention-above-55-2026-12-01.json'), JSON.stringify(INDEX_SPEC));
    await writeFile(join(marketsDir, 'trend-above-300-2026-12-01.json'), JSON.stringify(TREND_SPEC));
    await run({ snapshotsDir, marketsDir, imagesDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * The rail settles each card against the index snapshot, and a trend market
 * has no reading there: publishing it would render the momentum threshold as
 * an index threshold.
 */
test('the dashboard rail publishes index markets only', async () => {
  await withDirs(async ({ snapshotsDir, marketsDir, imagesDir }) => {
    const body = await dashboardData({ snapshotsDir, marketsDir, imagesDir });
    const markets = await publishedMarkets(body);

    assert.equal(markets.length, 1);
    assert.equal(markets[0]?.spec.kind, 'index-threshold');
  });
});

/** A subject market's printed spec is only complete with the key that signed it. */
test('the dashboard data publishes the snapshot signer', async () => {
  await withDirs(async ({ snapshotsDir, marketsDir, imagesDir }) => {
    const body = await dashboardData({ snapshotsDir, marketsDir, imagesDir });
    const line = body
      .split('\n')
      .find((row) => row.startsWith('window.PULSE_SIGNER = '));

    assert.equal(line, `window.PULSE_SIGNER = "${SIGNER}";`);
  });
});
