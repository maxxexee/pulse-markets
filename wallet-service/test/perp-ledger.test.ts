/**
 * Ledger flow tests against a stubbed database client.
 *
 * There is no Postgres in this environment, so these tests do not prove the SQL
 * parses. They do prove the wiring: which index a position stores, which delta
 * close settles, when the sweep fires, and that the open interest cap refuses
 * before anything is written. The queries are matched on their text so a change
 * to a statement here is visible.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { signPayload, signerFromKey } from '@pulse/index-core/attestation.ts';
import { canonicalJson } from '@pulse/index-core/snapshot.ts';
import { PerpLedger, type MarginBinder, type PerpConfig, type TapeTick } from '../src/perp.ts';

const CONFIG: PerpConfig = {
  tapePublicKey: 'test-key',
  tickMaxAgeSec: 180,
  depth: 2500,
  feeBps: 10,
  maintenanceBps: 500,
  maxLeverage: 5,
  fundingCapPerHour: 0.005,
  demoBalance: 1000,
  maxCollateral: 250,
  maxOpenInterest: 5000,
};

interface Call {
  readonly text: string;
  readonly values: readonly unknown[];
}

type Row = Record<string, unknown>;

function near(actual: number, expected: number, tolerance = 0.01): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual} is not within ${tolerance} of ${expected}`,
  );
}

class FakeDb {
  readonly calls: Call[] = [];
  balance = '1000';
  market: Row = { skew: '0', funding_index: '0', hours: '0' };
  openInterest = '0';
  locked: Row | null = null;
  open: readonly Row[] = [];
  nextId = '1';

  pool(): Pool {
    return { connect: async () => this.client() } as unknown as Pool;
  }

  /** Every call whose text contains one of the needles, in order. */
  find(...needles: readonly string[]): readonly Call[] {
    return this.calls.filter((call) => needles.every((needle) => call.text.includes(needle)));
  }

  private client(): PoolClient {
    return {
      query: async (text: string, values?: readonly unknown[]) => {
        this.calls.push({ text, values: values ?? [] });
        const rows = this.answer(text);
        return { rows, rowCount: rows.length };
      },
      release: () => undefined,
    } as unknown as PoolClient;
  }

  private answer(text: string): Row[] {
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return [];
    if (text.includes('INSERT INTO pulse_perp_positions')) return [{ id: this.nextId }];
    if (text.includes('INSERT INTO pulse_perp_fills')) return [];
    if (text.includes('SELECT balance FROM pulse_perp_accounts')) return [{ balance: this.balance }];
    if (text.includes('SELECT skew, funding_index')) return [this.market];
    if (text.includes('SELECT COALESCE(SUM(size * entry_price)')) {
      return [{ total: this.openInterest }];
    }
    if (text.includes('WHERE id = $1 AND user_id = $2 AND entity_id = $3')) {
      return this.locked === null ? [] : [this.locked];
    }
    if (text.includes('WHERE user_id = $1 AND entity_id = $2')) return [...this.open];
    return [];
  }
}

function position(overrides: Row = {}): Row {
  return {
    id: '5',
    user_id: 'user',
    entity_id: 'nvidia',
    side: 'long',
    size: '4',
    entry_price: '100',
    collateral: '100',
    leverage: '2',
    open_fee: '0',
    funding_paid: '0',
    funding_index: '0',
    opened_at: new Date(),
    ...overrides,
  };
}

test('a fill stores the funding index the market is at, after the hours accrue', async () => {
  const db = new FakeDb();
  // Skew 500 at index 100 gives a 20 percent premium, so the rate is the cap.
  db.market = { skew: '500', funding_index: '0', hours: '2' };
  const ledger = new PerpLedger(db.pool(), CONFIG);

  await ledger.open('user', { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 }, 100);

  const accrual = db.find('SET funding_index')[0];
  assert.ok(accrual, 'the market should have been accrued');
  near(Number(accrual.values[1]), 0.01, 1e-9);

  const insert = db.find('INSERT INTO pulse_perp_positions')[0];
  assert.ok(insert, 'the position should have been written');
  near(Number(insert.values[8]), 0.01, 1e-9);
});

test('with a vault binder, open locks the receipt and writes no demo balance', async () => {
  const db = new FakeDb();
  const calls: { kind: string; key: number; amount: number }[] = [];
  const binder: MarginBinder = {
    free: async () => 1000,
    lock: async (_user, key, amount) => {
      calls.push({ kind: 'lock', key, amount });
      return 'lock-signature';
    },
    settle: async (_user, key, pnl) => {
      calls.push({ kind: 'settle', key, amount: pnl });
      return pnl;
    },
  };
  const ledger = new PerpLedger(db.pool(), CONFIG, binder);

  const opened = await ledger.open(
    'user',
    { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 2 },
    100,
  );

  assert.equal(opened.lockSignature, 'lock-signature');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.kind, 'lock');
  assert.equal(calls[0]?.key, 1);
  // Collateral plus the 10 bps open fee on the 200 notional.
  near(calls[0]?.amount ?? 0, 100.2, 1e-9);
  assert.equal(db.find('UPDATE pulse_perp_accounts').length, 0);
});

test('with a vault binder, close settles the net and writes no demo balance', async () => {
  const db = new FakeDb();
  db.market = { skew: '0', funding_index: '0', hours: '0' };
  db.locked = position({ id: '5', collateral: '100', open_fee: '0.5' });
  const calls: { kind: string; key: number; amount: number }[] = [];
  const binder: MarginBinder = {
    free: async () => 1000,
    lock: async () => '',
    settle: async (_user, key, pnl) => {
      calls.push({ kind: 'settle', key, amount: pnl });
      return pnl;
    },
  };
  const ledger = new PerpLedger(db.pool(), CONFIG, binder);

  const result = await ledger.close('user', 5, 'nvidia', 100);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.key, 5);
  // The result the receipt holds is the one the ledger reports.
  near(calls[0]?.amount ?? 0, result.net, 1e-9);
  assert.equal(db.find('UPDATE pulse_perp_accounts').length, 0);
});

test('a market with no elapsed hours writes no funding update', async () => {
  const db = new FakeDb();
  db.market = { skew: '0', funding_index: '0.01', hours: '0' };
  const ledger = new PerpLedger(db.pool(), CONFIG);

  await ledger.quote('user', { entityId: 'nvidia', side: 'long', collateral: 10, leverage: 5 }, 100);
  assert.equal(db.find('SET funding_index').length, 0);
});

test('close settles funding from the index change since entry', async () => {
  const db = new FakeDb();
  db.market = { skew: '0', funding_index: '0.01', hours: '0' };
  db.locked = position();
  const ledger = new PerpLedger(db.pool(), CONFIG);

  const result = await ledger.close('user', 5, 'nvidia', 100);

  // 4 units at a mark of 100 over a 0.01 index change.
  near(result.funding, 4, 1e-9);
  // Close notional 400 against a depth of 2500 fills at 92, so the close loses.
  // The close fee is charged on the fill notional, not on the entry notional.
  near(result.fillPrice, 92, 1e-9);
  near(result.credit, 63.632, 1e-6);

  const update = db.find('UPDATE pulse_perp_positions', 'closed_at = now()')[0];
  assert.ok(update);
  near(Number(update.values[3]), 4, 1e-9);
  assert.equal(db.find('INSERT INTO pulse_perp_fills')[0]?.values[3], 'close');
});

test('the sweep liquidates the underwater position and leaves the healthy one', async () => {
  const db = new FakeDb();
  db.market = { skew: '0', funding_index: '0', hours: '0' };
  db.open = [
    position({ id: '1', size: '4.545', entry_price: '110' }),
    position({ id: '2', size: '1', entry_price: '100' }),
  ];

  // The sweep verifies its ticks, so the test signs one for a key it pins.
  const signer = signerFromKey(generateKeyPairSync('ed25519').privateKey);
  const tick: TapeTick = {
    schema: 'pulse.attention-tick/1',
    entityId: 'nvidia',
    label: 'Nvidia',
    at: new Date().toISOString(),
    windowSec: 300,
    indexPrice: 60,
    score: 30,
    status: 'ok',
    policyHash: 'hash',
  };
  const signed = {
    tick,
    attestation: signPayload(Buffer.from(canonicalJson(tick), 'utf8'), signer),
  };
  const desk = new PerpLedger(db.pool(), { ...CONFIG, tapePublicKey: signer.publicKey });

  const result = await desk.sweep('user', [{ entityId: 'nvidia', tick: signed }]);

  assert.equal(result.liquidated.length, 1);
  assert.equal(result.liquidated[0]?.positionId, 1);
  // The first position is deeply underwater, so its margin is gone.
  assert.equal(result.liquidated[0]?.credit, 0);
  const fills = db.find('INSERT INTO pulse_perp_fills');
  assert.equal(fills.length, 1);
  assert.equal(fills[0]?.values[3], 'liquidation');
  assert.equal(result.balance, 1000);
});

test('the per-side cap refuses before any position is written', async () => {
  const db = new FakeDb();
  db.openInterest = '4800';
  const ledger = new PerpLedger(db.pool(), CONFIG);

  await assert.rejects(
    ledger.open('user', { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 }, 100),
    /open interest cap/,
  );
  assert.equal(db.find('INSERT INTO pulse_perp_positions').length, 0);
  assert.equal(db.find('INSERT INTO pulse_perp_fills').length, 0);
});

test('a position owned by someone else is not closed', async () => {
  const db = new FakeDb();
  db.locked = null;
  const ledger = new PerpLedger(db.pool(), CONFIG);

  await assert.rejects(ledger.close('user', 5, 'nvidia', 100), /not open/);
  assert.equal(db.find('UPDATE pulse_perp_positions', 'closed_at = now()').length, 0);
});
