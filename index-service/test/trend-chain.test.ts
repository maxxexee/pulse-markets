import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { signerFromKey, signPayload, type Signer } from '@pulse/index-core/attestation.ts';
import { DISCOVERY_V1 } from '@pulse/index-core/discovery.ts';
import { canonicalJson, type IndexSnapshot } from '@pulse/index-core/snapshot.ts';
import { signTrendEpoch } from '@pulse/index-core/trend-epoch.ts';
import { coveragePayload } from '../src/app/trend-coverage.ts';
import {
  chainManifest,
  indexCommitmentFor,
  publishTrendEpoch,
  readSignedTrendEpoch,
  trendEpochFor,
  trendsDir,
  verifyTrendChain,
} from '../src/app/trend-epoch.ts';
import type { DiscoveryRecord } from '../src/app/discovery.ts';

function signer() {
  const { privateKey } = generateKeyPairSync('ed25519');
  return signerFromKey(privateKey);
}

function record(day: string, topic: string): DiscoveryRecord {
  return {
    day,
    generatedAt: `${day}T01:00:00.000Z`,
    method: 'wikipedia-top-v1',
    settings: DISCOVERY_V1,
    contextModel: null,
    entries: [
      {
        article: topic,
        topic: topic.replaceAll('_', ' '),
        views: 100_000,
        baseline: 10_000,
        baselineDays: 7,
        momentum: 900,
        link: `https://en.wikipedia.org/wiki/${topic}`,
        imageUrl: null,
        sources: [],
      },
    ],
  };
}

async function tempSnapshots(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'pulse-chain-'));
}

/**
 * A signed index day, minimal on purpose: the chain checks the attestation over
 * whatever object the file holds, not the snapshot's internal shape.
 */
async function writeSnapshot(
  snapshotsDir: string,
  day: string,
  score: number,
  key: Signer,
): Promise<string> {
  const snapshot = { epochDay: day, index: { score } } as unknown as IndexSnapshot;
  const attestation = signPayload(Buffer.from(canonicalJson(snapshot), 'utf8'), key);
  await writeFile(
    join(snapshotsDir, `${day}.json`),
    JSON.stringify({ snapshot, attestation }, null, 2),
  );
  return attestation.payloadSha256;
}

test('the first published day starts the chain at genesis', async () => {
  const snapshotsDir = await tempSnapshots();
  const signed = await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: signer(),
    now: new Date('2026-11-20T00:00:00Z'),
  });
  assert.equal(signed.trends.prevDigest, 'genesis');
  const chain = await verifyTrendChain(snapshotsDir);
  assert.equal(chain.ok, true);
  assert.equal(chain.chainStart, '2026-11-19');
  assert.deepEqual(chain.problems, []);
});

test('each day commits to the payload hash of the day before it', async () => {
  const snapshotsDir = await tempSnapshots();
  const key = signer();
  const first = await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-20T00:00:00Z'),
  });
  const second = await publishTrendEpoch({
    record: record('2026-11-20', 'B'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-21T00:00:00Z'),
  });
  assert.equal(second.trends.prevDigest, first.attestation.payloadSha256);
  const chain = await verifyTrendChain(snapshotsDir);
  assert.equal(chain.ok, true);
  assert.deepEqual(
    chain.days.map((entry) => entry.day),
    ['2026-11-19', '2026-11-20'],
  );
});

test('a day signed before chaining still anchors the first link', async () => {
  const snapshotsDir = await tempSnapshots();
  const key = signer();
  // The shape every epoch published up to 2026-11-18 has: signed, no link.
  const legacy = signTrendEpoch(trendEpochFor(record('2026-11-18', 'A'), new Date('2026-11-19T00:00:00Z')), key);
  const dir = trendsDir(snapshotsDir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '2026-11-18.json'), JSON.stringify(legacy, null, 2));

  const chained = await publishTrendEpoch({
    record: record('2026-11-19', 'B'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-20T00:00:00Z'),
  });
  assert.equal(chained.trends.prevDigest, legacy.attestation.payloadSha256);
  const chain = await verifyTrendChain(snapshotsDir);
  assert.equal(chain.ok, true);
  assert.equal(chain.chainStart, '2026-11-19');
  assert.deepEqual(
    chain.days.map((entry) => [entry.day, entry.prevDigest === null]),
    [
      ['2026-11-18', true],
      ['2026-11-19', false],
    ],
  );
});

test('an edited day breaks the chain even though its own signature is intact', async () => {
  const snapshotsDir = await tempSnapshots();
  const key = signer();
  await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-20T00:00:00Z'),
  });
  await publishTrendEpoch({
    record: record('2026-11-20', 'B'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-21T00:00:00Z'),
  });
  const path = join(trendsDir(snapshotsDir), '2026-11-19.json');
  const body = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  const trends = body.trends as { entries: Array<Record<string, unknown>> };
  trends.entries[0]!.views = 1;
  await writeFile(path, JSON.stringify(body, null, 2));

  const chain = await verifyTrendChain(snapshotsDir);
  assert.equal(chain.ok, false);
  assert.match(chain.problems.join('; '), /2026-11-19: signature/);
});

test('a backfilled day exposes the link the later day skipped', async () => {
  const snapshotsDir = await tempSnapshots();
  const key = signer();
  const first = await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-20T00:00:00Z'),
  });
  // 11-20 is missing when 11-21 is signed, so 11-21 commits to 11-19. The
  // backfill is published afterwards with its own valid link. Every signature
  // is genuine; only the order is impossible, which is what the chain catches.
  const third = await publishTrendEpoch({
    record: record('2026-11-21', 'C'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-22T00:00:00Z'),
  });
  const backfilled = await publishTrendEpoch({
    record: record('2026-11-20', 'B'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-22T01:00:00Z'),
  });
  assert.equal(third.trends.prevDigest, first.attestation.payloadSha256);
  assert.equal(backfilled.trends.prevDigest, first.attestation.payloadSha256);

  const chain = await verifyTrendChain(snapshotsDir);
  assert.equal(chain.ok, false);
  assert.match(chain.problems.join('; '), /2026-11-21: commits to/);
});

test('a published day is not signed a second time', async () => {
  const snapshotsDir = await tempSnapshots();
  const key = signer();
  const first = await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-20T00:00:00Z'),
  });
  // Signing again would swap the payload hash the next epoch commits to.
  await assert.rejects(
    publishTrendEpoch({
      record: record('2026-11-19', 'B'),
      snapshotsDir,
      signer: key,
      now: new Date('2026-11-21T00:00:00Z'),
    }),
    /already has a signed trend epoch/,
  );
  const kept = await readSignedTrendEpoch(join(trendsDir(snapshotsDir), '2026-11-19.json'));
  assert.equal(kept?.attestation.payloadSha256, first.attestation.payloadSha256);
  assert.equal((await verifyTrendChain(snapshotsDir)).ok, true);
});

test('an epoch commits to its index day, and a swapped snapshot is caught', async () => {
  const snapshotsDir = await tempSnapshots();
  const key = signer();
  const hash = await writeSnapshot(snapshotsDir, '2026-11-19', 50, key);

  const commitment = await indexCommitmentFor(snapshotsDir, '2026-11-19');
  assert.equal(commitment?.payloadSha256, hash);
  assert.equal(commitment?.signer, key.publicKey);

  const signed = await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: key,
    index: commitment ?? undefined,
    now: new Date('2026-11-20T00:00:00Z'),
  });
  assert.equal(signed.trends.index?.payloadSha256, hash);

  const chain = await verifyTrendChain(snapshotsDir);
  assert.equal(chain.ok, true);
  assert.equal(chain.days[0]?.indexPayloadSha256, hash);

  // A differently signed snapshot for the same day. Both signatures are real;
  // the anchored epoch no longer describes the file that is published.
  await writeSnapshot(snapshotsDir, '2026-11-19', 60, key);
  const swapped = await verifyTrendChain(snapshotsDir);
  assert.equal(swapped.ok, false);
  assert.match(swapped.problems.join('; '), /commits to index/);

  // A day whose snapshot is gone is a problem, not a pass.
  await unlink(join(snapshotsDir, '2026-11-19.json'));
  const missing = await verifyTrendChain(snapshotsDir);
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join('; '), /missing or does not verify/);
});

test('an unsigned snapshot cannot become a commitment', async () => {
  const snapshotsDir = await tempSnapshots();
  await writeFile(
    join(snapshotsDir, '2026-11-19.json'),
    JSON.stringify({ snapshot: { epochDay: '2026-11-19' } }),
  );
  assert.equal(await indexCommitmentFor(snapshotsDir, '2026-11-19'), null);
  assert.equal(await indexCommitmentFor(snapshotsDir, '2026-11-20'), null);
});

test('the chain manifest carries an onchain account when one is supplied', async () => {
  const snapshotsDir = await tempSnapshots();
  const signed = await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: signer(),
    now: new Date('2026-11-20T00:00:00Z'),
  });
  const chain = await verifyTrendChain(snapshotsDir);
  const anchored = JSON.parse(
    chainManifest(chain, new Map([[signed.trends.epochDay, 'DayAccount111']])),
  ) as { days: Array<{ day: string; anchor?: string }> };
  assert.equal(anchored.days[0]?.anchor, 'DayAccount111');

  const plain = JSON.parse(chainManifest(chain)) as {
    days: Array<{ day: string; anchor?: string }>;
  };
  assert.equal('anchor' in (plain.days[0] ?? {}), false);
});

test('the coverage inventory lists only days that were actually signed', async () => {
  const snapshotsDir = await tempSnapshots();
  const key = signer();
  const first = await publishTrendEpoch({
    record: record('2026-11-19', 'A'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-20T00:00:00Z'),
  });
  await publishTrendEpoch({
    record: record('2026-11-20', 'A'),
    snapshotsDir,
    signer: key,
    now: new Date('2026-11-21T00:00:00Z'),
  });
  // A file without a signature is not coverage, however it got there.
  await writeFile(join(trendsDir(snapshotsDir), '2026-11-21.json'), '{"trends":{},"attestation":{}}');

  const coverage = JSON.parse(await coveragePayload(snapshotsDir)) as {
    days: string[];
    topics: Array<{ article: string; entries: Array<{ day: string; payloadSha256: string }> }>;
  };
  assert.deepEqual(coverage.days, ['2026-11-19', '2026-11-20']);
  assert.equal(coverage.topics.length, 1);
  assert.equal(coverage.topics[0]?.article, 'A');
  assert.equal(coverage.topics[0]?.entries.length, 2);
  assert.equal(coverage.topics[0]?.entries[0]?.payloadSha256, first.attestation.payloadSha256);
});
