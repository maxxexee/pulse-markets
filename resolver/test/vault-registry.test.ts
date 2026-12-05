import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChainVaultState } from '../src/adapters/bet-vault.ts';
import {
  formatUnits,
  parseVaultRegistry,
  VaultRegistryError,
  vaultDocument,
  vaultReadout,
} from '../src/app/vault-registry.ts';

const VAULT = '7q1FnvySyY1mDGQQD2Kpqx2YwS6MtVaNEhxTWqiKHKx';

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    vault: VAULT,
    topic: 'Grand Theft Auto VI',
    kind: 'trend',
    epochDay: '2026-12-01',
    threshold: 300,
    comparison: 'above',
    ...overrides,
  };
}

function state(overrides: Partial<ChainVaultState> = {}): ChainVaultState {
  return {
    vault: VAULT,
    authority: 'AQ3T2eBduTxP4efJEJ6dASnFj3REBVyZEKLdT58xCatr',
    collateralMint: 'DAmJXCEBFggX9cKkpYTseaLtrsbnecJ8gZoCGGucfKCJ',
    name: 'PULSE GTA VI above 300 on 2026-12-01',
    decimals: 6,
    commitEndTs: 1_000,
    marketEndTs: 2_000,
    yesTotal: '5000000',
    noTotal: '20000000',
    stakeTotal: '25000000',
    minTotal: '20000000',
    commitCount: 2,
    launched: true,
    priceBps: 2000,
    market: 'gZBGKW1pf42xXSqEGZKQVbGWkAtNTJw2P6oAxHpzKbY',
    winningSide: 1,
    settled: true,
    payoutPool: '25000000',
    paidOut: '25000000',
    refunding: false,
    voided: false,
    ...overrides,
  };
}

test('the registry accepts a vault and keeps its terms', () => {
  const [parsed] = parseVaultRegistry({ vaults: [entry()] });
  assert.equal(parsed?.vault, VAULT);
  assert.equal(parsed?.topic, 'Grand Theft Auto VI');
  assert.equal(parsed?.threshold, 300);
});

test('a subject entry keeps the entity it settles', () => {
  const [parsed] = parseVaultRegistry({
    vaults: [entry({ kind: 'attention', entityId: 'nvidia' })],
  });
  assert.equal(parsed?.entityId, 'nvidia');
});

test('a malformed vault is refused by index, not by file', () => {
  assert.throws(
    () => parseVaultRegistry({ vaults: [entry({ vault: 'not-an-address' })] }),
    (error: unknown) => error instanceof VaultRegistryError && /vaults\[0\]/.test(error.message),
  );
  assert.throws(() => parseVaultRegistry({ vaults: [entry({ kind: 'meme' })] }), VaultRegistryError);
  assert.throws(
    () => parseVaultRegistry({ vaults: [entry({ epochDay: '01-12-2026' })] }),
    VaultRegistryError,
  );
  assert.throws(() => parseVaultRegistry({}), VaultRegistryError);
  assert.deepEqual(parseVaultRegistry({ vaults: [] }), []);
});

test('the same vault twice is a registry error', () => {
  assert.throws(
    () => parseVaultRegistry({ vaults: [entry(), entry()] }),
    /vault listed twice/,
  );
});

test('base units keep the digits the chain holds', () => {
  assert.equal(formatUnits('25000000', 6), 25);
  assert.equal(formatUnits('1', 6), 0.000001);
});

test('a settled vault reports the side and the frozen pool', () => {
  const readout = vaultReadout(state(), 5_000);
  assert.equal(readout.phase, 'settled');
  assert.match(readout.reason, /Settled yes/);
  assert.match(readout.reason, /25\.00/);
});

test('a vault under its minimum is never shown as tradeable', () => {
  const readout = vaultReadout(
    state({ launched: false, settled: false, commitEndTs: 1_000, stakeTotal: '5000000' }),
    5_000,
  );
  assert.equal(readout.phase, 'below-minimum');
  assert.match(readout.reason, /No market yet/);
});

test('an open stake window, a closed one above the minimum, and a live market differ', () => {
  const closedStake = state({ launched: false, settled: false, commitEndTs: 1_000 });
  assert.equal(vaultReadout(closedStake, 500).phase, 'staking');
  assert.equal(vaultReadout(closedStake, 1_500).phase, 'ready-to-launch');
  assert.equal(vaultReadout(state({ settled: false }), 1_500).phase, 'trading');
  assert.equal(vaultReadout(state({ settled: false }), 2_500).phase, 'awaiting-resolution');
});

test('a voided vault is refundable, not settled', () => {
  const readout = vaultReadout(state({ voided: true, settled: false }), 5_000);
  assert.equal(readout.phase, 'voided');
});

test('one unreadable vault is a row, not a failed document', async () => {
  const document = await vaultDocument(
    parseVaultRegistry({ vaults: [entry(), entry({ vault: VAULT.replace('7q1', '8q1') })] }),
    async (vault) => {
      if (vault.vault.startsWith('8')) throw new Error('rpc refused');
      return state();
    },
    { checkedAt: '2026-12-01T00:00:00.000Z', rpcUrl: 'https://example.invalid', programId: 'prog' },
    5_000,
  );
  assert.equal(document.vaults.length, 2);
  assert.equal(document.vaults[0]?.state?.settled, true);
  assert.equal(document.vaults[1]?.state, null);
  assert.match(String(document.vaults[1]?.error), /rpc refused/);
});
