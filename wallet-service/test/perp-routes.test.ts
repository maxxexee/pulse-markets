import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PerpDesk, TapeTick } from '../src/perp.ts';
import { harness, request } from './harness.ts';

const TICK: TapeTick = {
  schema: 'pulse.attention-tick/1',
  entityId: 'elon-musk',
  label: 'Elon Musk',
  at: new Date().toISOString(),
  windowSec: 300,
  indexPrice: 104.64,
  score: 52.32,
  status: 'warming',
  policyHash: 'hash',
};

const DESK: PerpDesk = {
  limits: { maxCollateral: 250, maxLeverage: 5, maxOpenInterest: 5_000 },
  verifyTick: () => TICK,
  account: async () => ({
    balance: 1000,
    positions: [],
    config: {
      depth: 2500,
      feeBps: 10,
      maintenanceBps: 500,
      maxLeverage: 5,
      fundingCapPerHour: 0.005,
      maxCollateral: 250,
      maxOpenInterest: 5_000,
    },
  }),
  quote: async () => {
    throw new Error('not used');
  },
  open: async () => {
    throw new Error('not used');
  },
  close: async () => {
    throw new Error('not used');
  },
  sweep: async () => ({ liquidated: [], balance: 1000 }),
};

test('the perp account requires a session and returns the desk view', async () => {
  const { handler } = harness({ perp: DESK });
  const anonymous = await handler.fetch(request('/perp', { auth: false }));
  assert.equal(anonymous.status, 401);

  const response = await handler.fetch(request('/perp'));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { balance: number };
  assert.equal(body.balance, 1000);
});

test('the perp routes validate before the ledger is touched', async () => {
  const { handler } = harness({ perp: DESK });
  const badEntity = await handler.fetch(
    request('/perp/open', {
      method: 'POST',
      body: { entity: 'Elon Musk', side: 'long', collateral: 10, leverage: 2, tape: {} },
    }),
  );
  assert.equal(badEntity.status, 400);

  const badSide = await handler.fetch(
    request('/perp/quote', {
      method: 'POST',
      body: { entity: 'elon-musk', side: 'up', collateral: 10, leverage: 2, tape: {} },
    }),
  );
  assert.equal(badSide.status, 400);
});
