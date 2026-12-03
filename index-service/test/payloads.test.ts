import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { historyPayload, marketsPayload } from '../src/app/payloads.ts';

async function withMarketsDir(
  files: Readonly<Record<string, string>>,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-markets-'));
  try {
    for (const [name, body] of Object.entries(files)) {
      await writeFile(join(dir, name), body);
    }
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The directory holds the vault registry beside the specs, and only the latter are cards. */
test('the vault registry is not published as a market', async () => {
  const spec = JSON.stringify({ id: 'a'.repeat(64), epochDay: '2026-11-15', threshold: 55 });
  const registry = JSON.stringify({ schema: 'pulse-vault-state/1', vaults: [] });
  await withMarketsDir({ 'attention-above-55-2026-11-15.json': spec, 'vault-state.json': registry }, async (dir) => {
    const payload = JSON.parse(await marketsPayload(dir)) as { markets: unknown[]; unreadable: string[] };

    assert.equal(payload.markets.length, 1);
    assert.deepEqual(payload.unreadable, []);
  });
});

test('the history carries each day fingerprint', async () => {
  const snapshot = {
    epochDay: '2026-12-01',
    definitionId: 'pulse-attention-v6',
    index: { score: 58.99 },
    momentum: null,
    coverage: { seriesScored: 18, seriesExpected: 21, coverageRatio: 0.8571 },
  };
  const hash = 'c4e4bd3391e5921a'.repeat(4);
  const attestation = { publicKey: 'key', payloadSha256: hash };
  await withMarketsDir(
    { '2026-12-01.json': JSON.stringify({ snapshot, attestation }) },
    async (dir) => {
      const payload = JSON.parse(await historyPayload(dir)) as {
        days: Array<{ payloadSha256: string | null; signer: string | null }>;
      };

      assert.equal(payload.days.length, 1);
      assert.equal(payload.days[0]?.payloadSha256, hash);
      assert.equal(payload.days[0]?.signer, 'key');
    },
  );
});

test('a day published without an attestation records null', async () => {
  const snapshot = {
    epochDay: '2026-11-20',
    definitionId: 'pulse-attention-v5',
    index: { score: 54.1 },
    momentum: null,
    coverage: { seriesScored: 18, seriesExpected: 21, coverageRatio: 0.8571 },
  };
  await withMarketsDir(
    { '2026-11-20.json': JSON.stringify({ snapshot }) },
    async (dir) => {
      const payload = JSON.parse(await historyPayload(dir)) as {
        days: Array<{ payloadSha256: string | null; signer: string | null }>;
      };

      assert.equal(payload.days[0]?.payloadSha256, null);
      assert.equal(payload.days[0]?.signer, null);
    },
  );
});

test('a broken spec is named rather than dropped', async () => {
  const spec = JSON.stringify({ id: 'a'.repeat(64), epochDay: '2026-11-15', threshold: 55 });
  await withMarketsDir({ 'attention-above-55-2026-11-15.json': spec, 'broken.json': '{' }, async (dir) => {
    const payload = JSON.parse(await marketsPayload(dir)) as { markets: unknown[]; unreadable: string[] };

    assert.equal(payload.markets.length, 1);
    assert.deepEqual(payload.unreadable, ['broken.json']);
  });
});
