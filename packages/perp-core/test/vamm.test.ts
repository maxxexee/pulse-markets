import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accrueFunding,
  closeQuote,
  equityAt,
  fundingFromIndex,
  fundingPayment,
  fundingRate,
  isLiquidatable,
  liquidationPriceFor,
  maintenanceMargin,
  markPrice,
  openQuote,
  positionPnl,
} from '../src/vamm.ts';

function near(actual: number, expected: number, tolerance = 0.01): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual.toFixed(6)} is not within ${tolerance} of ${expected}`,
  );
}

test('the mark is the index at zero skew and clamps at half depth', () => {
  near(markPrice({ indexPrice: 157, skew: 0, depth: 2500 }), 157);
  near(markPrice({ indexPrice: 157, skew: 1250, depth: 2500 }), 235.5);
  near(markPrice({ indexPrice: 157, skew: -1250, depth: 2500 }), 78.5);
  // Beyond the cap the mark stops moving.
  near(markPrice({ indexPrice: 157, skew: 2000, depth: 2500 }), 235.5);
  near(markPrice({ indexPrice: 157, skew: -2000, depth: 2500 }), 78.5);
});

test('a long pays the average fill and moves the mark by the full impact', () => {
  const quote = openQuote({
    indexPrice: 157,
    skew: 0,
    depth: 2500,
    side: 'long',
    collateral: 20,
    leverage: 5,
    feeBps: 10,
    maintenanceBps: 500,
  });
  near(quote.notional, 100);
  near(quote.markBefore, 157);
  near(quote.markAfter, 163.28);
  near(quote.fillPrice, 160.14);
  near(quote.size, 0.6245, 0.0002);
  near(quote.fee, 0.1);
  near(quote.newSkew, 100);
  near(quote.liquidationPrice, 134.85, 0.1);
  near(quote.immediatePnl, 1.96);
  assert.ok(quote.fillPrice > quote.markBefore && quote.fillPrice < quote.markAfter);
});

test('a short moves the mark down and profits from the move', () => {
  const quote = openQuote({
    indexPrice: 157,
    skew: 0,
    depth: 2500,
    side: 'short',
    collateral: 20,
    leverage: 5,
    feeBps: 10,
    maintenanceBps: 500,
  });
  near(quote.markBefore, 157);
  near(quote.markAfter, 150.72);
  near(quote.fillPrice, 153.86);
  near(quote.size, -0.6499, 0.0002);
  near(quote.newSkew, -100);
  near(quote.liquidationPrice, 175.85, 0.1);
  near(quote.immediatePnl, 2.04);
  assert.ok(quote.fillPrice < quote.markBefore && quote.fillPrice > quote.markAfter);
});

test('a trade past the skew cap is rejected', () => {
  assert.throws(
    () =>
      openQuote({
        indexPrice: 157,
        skew: 0,
        depth: 2500,
        side: 'long',
        collateral: 300,
        leverage: 5,
        feeBps: 10,
        maintenanceBps: 500,
      }),
    /skew cap/,
  );
});

test('leverage above the configured maximum is rejected', () => {
  assert.throws(
    () =>
      openQuote({
        indexPrice: 157,
        skew: 0,
        depth: 5000,
        side: 'long',
        collateral: 20,
        leverage: 6,
        feeBps: 10,
        maintenanceBps: 500,
      }),
    /leverage exceeds/,
  );
});

test('funding is capped, paid by longs above the index and by shorts below it', () => {
  near(fundingRate({ markPrice: 163.28, indexPrice: 157, capPerHour: 0.005 }), 0.005);
  near(fundingRate({ markPrice: 150.72, indexPrice: 157, capPerHour: 0.005 }), -0.005);

  const longPays = fundingPayment({
    size: 0.6245,
    markPrice: 163.28,
    ratePerHour: 0.005,
    hours: 1,
  });
  near(longPays, 0.5099, 0.001);
  assert.ok(longPays > 0);

  const shortPays = fundingPayment({
    size: -0.6499,
    markPrice: 150.72,
    ratePerHour: -0.005,
    hours: 1,
  });
  assert.ok(shortPays > 0, 'a short pays when the mark is below the index');

  const longReceives = fundingPayment({
    size: 0.6245,
    markPrice: 150.72,
    ratePerHour: -0.005,
    hours: 1,
  });
  assert.ok(longReceives < 0, 'a long receives when the mark is below the index');
});

test('equity meets maintenance at the liquidation price and not above it', () => {
  const quote = openQuote({
    indexPrice: 157,
    skew: 0,
    depth: 2500,
    side: 'long',
    collateral: 20,
    leverage: 5,
    feeBps: 10,
    maintenanceBps: 500,
  });
  const atLiquidation = equityAt({
    size: quote.size,
    entryPrice: quote.fillPrice,
    collateral: quote.collateral,
    markPrice: quote.liquidationPrice,
    fundingPaid: 0,
  });
  const required = maintenanceMargin({
    size: quote.size,
    markPrice: quote.liquidationPrice,
    maintenanceBps: 500,
  });
  near(atLiquidation, required, 0.02);
  assert.equal(
    isLiquidatable({
      size: quote.size,
      entryPrice: quote.fillPrice,
      collateral: quote.collateral,
      markPrice: quote.liquidationPrice - 0.01,
      fundingPaid: 0,
      maintenanceBps: 500,
    }),
    true,
  );
  assert.equal(
    isLiquidatable({
      size: quote.size,
      entryPrice: quote.fillPrice,
      collateral: quote.collateral,
      markPrice: quote.markAfter,
      fundingPaid: 0,
      maintenanceBps: 500,
    }),
    false,
  );
});

test('a long round trip pays the impact and the fees', () => {
  const open = openQuote({
    indexPrice: 157,
    skew: 0,
    depth: 2500,
    side: 'long',
    collateral: 20,
    leverage: 5,
    feeBps: 10,
    maintenanceBps: 500,
  });
  const close = closeQuote({
    indexPrice: 157,
    skew: 100,
    depth: 2500,
    position: { size: open.size, entryPrice: open.fillPrice, fundingPaid: 0.1 },
    feeBps: 10,
  });
  near(close.markBefore, 163.28);
  near(close.fillPrice, 160.08);
  near(close.newSkew, -1.96, 0.05);
  near(close.pnl, -0.04);
  near(close.fee, 0.1);
  near(close.funding, 0.1);
  near(close.net, -0.24);
  near(close.net, close.pnl - close.fee - close.funding, 1e-9);
});

test('a short round trip closes near the entry after the impact', () => {
  const open = openQuote({
    indexPrice: 157,
    skew: 0,
    depth: 2500,
    side: 'short',
    collateral: 20,
    leverage: 5,
    feeBps: 10,
    maintenanceBps: 500,
  });
  const close = closeQuote({
    indexPrice: 157,
    skew: -100,
    depth: 2500,
    position: { size: open.size, entryPrice: open.fillPrice, fundingPaid: 0 },
    feeBps: 10,
  });
  near(close.markBefore, 150.72);
  near(close.fillPrice, 153.8);
  near(close.newSkew, -2.04, 0.05);
  near(close.pnl, 0.04);
  near(close.net, -0.06);
});

test('invalid sizes and a zero maintenance margin are rejected', () => {
  assert.throws(
    () =>
      liquidationPriceFor({
        size: 0,
        entryPrice: 100,
        collateral: 20,
        maintenanceBps: 500,
      }),
    /size/,
  );
  assert.throws(
    () =>
      liquidationPriceFor({
        size: 1,
        entryPrice: 100,
        collateral: 20,
        maintenanceBps: 0,
      }),
    /maintenanceBps/,
  );
  assert.throws(
    () =>
      closeQuote({
        indexPrice: 157,
        skew: 0,
        depth: 2500,
        position: { size: 0, entryPrice: 160, fundingPaid: 0 },
        feeBps: 10,
      }),
    /size/,
  );
  assert.throws(
    () => markPrice({ indexPrice: 157, skew: 0, depth: 0 }),
    /depth/,
  );
});

test('PnL is signed: a short gains when the mark falls and loses when it rises', () => {
  near(positionPnl({ size: -1, entryPrice: 100, markPrice: 90 }), 10);
  near(positionPnl({ size: -1, entryPrice: 100, markPrice: 110 }), -10);
  near(positionPnl({ size: 2, entryPrice: 100, markPrice: 90 }), -20);
});

test('the funding index accumulates the rate over the hours it covers', () => {
  near(accrueFunding({ index: 0, ratePerHour: 0.001, hours: 6 }), 0.006, 1e-12);
  near(accrueFunding({ index: 0.01, ratePerHour: -0.002, hours: 0.5 }), 0.009, 1e-12);
  assert.throws(() => accrueFunding({ index: 0, ratePerHour: 0.001, hours: -1 }), /zero or more/);
});

test('a position pays the index change, and the short is not a special case', () => {
  // Long 4 units at a mark of 100 over a 0.006 index change pays 2.4.
  near(fundingFromIndex({ index: 0.006, entryIndex: 0, size: 4, markPrice: 100 }), 2.4, 1e-12);
  // The same notional short receives it.
  near(fundingFromIndex({ index: 0.006, entryIndex: 0, size: -4, markPrice: 100 }), -2.4, 1e-12);
  // Opening after the accrual owes nothing.
  near(fundingFromIndex({ index: 0.01, entryIndex: 0.01, size: 4, markPrice: 100 }), 0, 1e-12);
});
