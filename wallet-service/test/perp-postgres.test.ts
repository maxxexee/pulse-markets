/**
 * The perp ledger against a real Postgres.
 *
 * Opt-in on purpose: the suite must run on a machine with no database, and the
 * fixtures here truncate tables. Set PERP_TEST_DATABASE_URL to a throwaway
 * database whose name contains "test"; the guard below refuses anything else so
 * a copied URL cannot wipe a real ledger.
 *
 *   createdb pulse_perp_test
 *   node --test test/perp-postgres.test.ts
 *
 * It exercises what the stub test cannot: that the statements parse, that
 * numeric columns round as expected, that the market row is locked, and that a
 * close and a sweep leave the four tables consistent.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { signPayload, signerFromKey } from '@pulse/index-core/attestation.ts';
import { canonicalJson } from '@pulse/index-core/snapshot.ts';
import { ensureSchema } from '../src/store.ts';
import { PerpLedger, type PerpConfig, type TapeTick } from '../src/perp.ts';

const DATABASE_URL = process.env['PERP_TEST_DATABASE_URL'];
const databaseName = DATABASE_URL === undefined ? '' : new URL(DATABASE_URL).pathname.slice(1);
const enabled = DATABASE_URL !== undefined && /test/i.test(databaseName);
const skip = enabled
  ? false
  : 'set PERP_TEST_DATABASE_URL to a throwaway database whose name contains "test"';

const signer = signerFromKey(generateKeyPairSync('ed25519').privateKey);

const CONFIG: PerpConfig = {
  tapePublicKey: signer.publicKey,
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

const pool = enabled ? new Pool({ connectionString: DATABASE_URL }) : null;

function near(actual: number, expected: number, tolerance = 0.01): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual} is not within ${tolerance} of ${expected}`,
  );
}

async function reset(): Promise<void> {
  if (pool === null) return;
  await ensureSchema(pool);
  await pool.query(
    `TRUNCATE pulse_perp_fills, pulse_perp_positions, pulse_perp_markets,
              pulse_perp_accounts RESTART IDENTITY`,
  );
}

function ledger(config: PerpConfig = CONFIG): PerpLedger {
  if (pool === null) throw new Error('no database');
  return new PerpLedger(pool, config);
}

test('postgres: an open debits margin and stores the funding index', { skip }, async () => {
  await reset();
  const opened = await ledger().open(
    'u1',
    { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 },
    100,
  );

  assert.ok(opened.positionId > 0);
  const row = await pool!.query<{
    size: string;
    entry_price: string;
    funding_index: string;
    collateral: string;
  }>(
    `SELECT size, entry_price, funding_index, collateral
       FROM pulse_perp_positions WHERE id = $1`,
    [opened.positionId],
  );
  const position = row.rows[0];
  assert.ok(position);
  near(Number(position.entry_price), opened.quote.fillPrice);
  near(Number(position.size), opened.quote.size);
  near(Number(position.collateral), 100);

  const account = await pool!.query<{ balance: string }>(
    'SELECT balance FROM pulse_perp_accounts WHERE user_id = $1',
    ['u1'],
  );
  near(Number(account.rows[0]?.balance), 1000 - 100 - opened.quote.fee);

  const market = await pool!.query<{ skew: string }>(
    'SELECT skew FROM pulse_perp_markets WHERE entity_id = $1',
    ['nvidia'],
  );
  near(Number(market.rows[0]?.skew), opened.quote.newSkew);

  const fill = await pool!.query<{ kind: string; net: string }>(
    'SELECT kind, net FROM pulse_perp_fills WHERE position_id = $1',
    [opened.positionId],
  );
  assert.equal(fill.rows[0]?.kind, 'open');
  near(Number(fill.rows[0]?.net), -(100 + opened.quote.fee));
});

test('postgres: funding accrues over the hours held and settles at close', { skip }, async () => {
  await reset();
  const book = ledger();
  const opened = await book.open(
    'u2',
    { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 },
    100,
  );
  // Two hours at the capped rate. The skew the fill left is 500, so the mark is
  // 120 against an index of 100 and the premium is above the cap.
  await pool!.query(
    `UPDATE pulse_perp_markets SET funding_at = now() - interval '2 hours'
      WHERE entity_id = 'nvidia'`,
  );

  const closed = await book.close('u2', opened.positionId, 'nvidia', 100);
  assert.ok(closed.funding > 0, `funding should be positive, got ${closed.funding}`);
  near(closed.funding, Number(opened.quote.size) * 120 * 0.01, 1e-4);

  const market = await pool!.query<{ funding_index: string }>(
    `SELECT funding_index FROM pulse_perp_markets WHERE entity_id = 'nvidia'`,
  );
  near(Number(market.rows[0]?.funding_index), 0.01, 1e-6);

  const row = await pool!.query<{ funding_paid: string; closed: boolean }>(
    `SELECT funding_paid, closed_at IS NOT NULL AS closed
       FROM pulse_perp_positions WHERE id = $1`,
    [opened.positionId],
  );
  assert.equal(row.rows[0]?.closed, true);
  near(Number(row.rows[0]?.funding_paid), closed.funding, 1e-6);

  const fill = await pool!.query<{ kind: string }>(
    `SELECT kind FROM pulse_perp_fills WHERE position_id = $1 ORDER BY id DESC LIMIT 1`,
    [opened.positionId],
  );
  assert.equal(fill.rows[0]?.kind, 'close');

  const account = await pool!.query<{ balance: string }>(
    'SELECT balance FROM pulse_perp_accounts WHERE user_id = $1',
    ['u2'],
  );
  near(Number(account.rows[0]?.balance), 1000 - 100 - opened.quote.fee + closed.credit, 1e-4);
});

test('postgres: the per-side cap refuses a second fill', { skip }, async () => {
  await reset();
  const tight = ledger({ ...CONFIG, maxOpenInterest: 600 });
  await tight.open('u3', { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 }, 100);
  await assert.rejects(
    tight.open('u3', { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 }, 100),
    /open interest cap/,
  );
  const open = await pool!.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM pulse_perp_positions WHERE closed_at IS NULL`,
  );
  assert.equal(open.rows[0]?.count, '1');
});

test('postgres: the sweep liquidates an underwater position at the tick', { skip }, async () => {
  await reset();
  const book = ledger();
  const opened = await book.open(
    'u4',
    { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 },
    100,
  );
  const tick: TapeTick = {
    schema: 'pulse.attention-tick/1',
    entityId: 'nvidia',
    label: 'Nvidia',
    at: new Date().toISOString(),
    windowSec: 300,
    indexPrice: 50,
    score: 25,
    status: 'ok',
    policyHash: 'hash',
  };
  const signed = {
    tick,
    attestation: signPayload(Buffer.from(canonicalJson(tick), 'utf8'), signer),
  };

  const swept = await book.sweep('u4', [{ entityId: 'nvidia', tick: signed }]);
  assert.equal(swept.liquidated.length, 1);
  assert.equal(swept.liquidated[0]?.positionId, opened.positionId);
  assert.equal(swept.liquidated[0]?.credit, 0);

  const row = await pool!.query<{ closed: boolean }>(
    `SELECT closed_at IS NOT NULL AS closed FROM pulse_perp_positions WHERE id = $1`,
    [opened.positionId],
  );
  assert.equal(row.rows[0]?.closed, true);

  const fill = await pool!.query<{ kind: string }>(
    `SELECT kind FROM pulse_perp_fills WHERE position_id = $1 ORDER BY id DESC LIMIT 1`,
    [opened.positionId],
  );
  assert.equal(fill.rows[0]?.kind, 'liquidation');

  const account = await pool!.query<{ balance: string }>(
    'SELECT balance FROM pulse_perp_accounts WHERE user_id = $1',
    ['u4'],
  );
  // The margin is lost, so the balance is what the open left behind.
  near(Number(account.rows[0]?.balance), 1000 - 100 - opened.quote.fee, 1e-4);
});

test('postgres: a second sweep leaves an already closed position alone', { skip }, async () => {
  await reset();
  const book = ledger();
  const opened = await book.open(
    'u5',
    { entityId: 'nvidia', side: 'long', collateral: 100, leverage: 5 },
    100,
  );
  const tick: TapeTick = {
    schema: 'pulse.attention-tick/1',
    entityId: 'nvidia',
    label: 'Nvidia',
    at: new Date().toISOString(),
    windowSec: 300,
    indexPrice: 40,
    score: 20,
    status: 'ok',
    policyHash: 'hash',
  };
  const signed = {
    tick,
    attestation: signPayload(Buffer.from(canonicalJson(tick), 'utf8'), signer),
  };
  await book.sweep('u5', [{ entityId: 'nvidia', tick: signed }]);
  const again = await book.sweep('u5', [{ entityId: 'nvidia', tick: signed }]);
  assert.equal(again.liquidated.length, 0);

  const fills = await pool!.query<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM pulse_perp_fills WHERE position_id = $1',
    [opened.positionId],
  );
  // One open, one liquidation, and nothing from the second sweep.
  assert.equal(fills.rows[0]?.count, '2');
});

test.after(async () => {
  if (pool !== null) await pool.end();
});
