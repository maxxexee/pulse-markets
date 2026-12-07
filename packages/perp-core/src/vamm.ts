/**
 * Deterministic vAMM math for the attention perp.
 *
 * The virtual market has one linear curve:
 *
 *   mark = indexPrice * (1 + clamp(skew / depth, -maxSkewRatio, maxSkewRatio))
 *
 * A trade changes the skew. The fill is the average mark across the trade, which
 * is the exact integral of the linear curve over the notional. That means the
 * mark moves by the full impact while the fill sits halfway, and a round trip
 * pays the impact plus fees. That cost is the market's spread, not a bug.
 *
 * Sizes are signed in index units: positive is long, negative is short. Notional
 * is USDC. Funding is quoted per hour and positive means the long pays.
 *
 * No I/O, no clock, no randomness. The ledger and the UI can both call this and
 * arrive at the same number.
 */

export type Side = 'long' | 'short';

export interface MarkInput {
  readonly indexPrice: number;
  readonly skew: number;
  readonly depth: number;
  /** Fraction of depth the skew may reach. Default 0.5. */
  readonly maxSkewRatio?: number;
}

export interface OpenInput {
  readonly indexPrice: number;
  readonly skew: number;
  readonly depth: number;
  readonly side: Side;
  readonly collateral: number;
  readonly leverage: number;
  readonly feeBps: number;
  readonly maintenanceBps: number;
  readonly maxSkewRatio?: number;
  readonly maxLeverage?: number;
}

export interface OpenQuote {
  readonly side: Side;
  readonly collateral: number;
  readonly leverage: number;
  readonly notional: number;
  readonly fee: number;
  readonly fillPrice: number;
  readonly markBefore: number;
  readonly markAfter: number;
  readonly size: number;
  readonly newSkew: number;
  readonly liquidationPrice: number;
  /** Mark-to-market PnL immediately after the fill, before fees. */
  readonly immediatePnl: number;
}

export interface ClosePosition {
  readonly size: number;
  readonly entryPrice: number;
  /** Positive means the position has paid funding; negative means it received. */
  readonly fundingPaid: number;
}

export interface CloseInput {
  readonly indexPrice: number;
  readonly skew: number;
  readonly depth: number;
  readonly position: ClosePosition;
  readonly feeBps: number;
  readonly maxSkewRatio?: number;
}

export interface CloseQuote {
  readonly fillPrice: number;
  readonly markBefore: number;
  readonly markAfter: number;
  readonly pnl: number;
  readonly fee: number;
  readonly funding: number;
  readonly net: number;
  readonly newSkew: number;
}

export interface LiquidationInput {
  readonly size: number;
  readonly entryPrice: number;
  readonly collateral: number;
  readonly maintenanceBps: number;
}

export interface EquityInput {
  readonly size: number;
  readonly entryPrice: number;
  readonly collateral: number;
  readonly markPrice: number;
  readonly fundingPaid: number;
}

export interface MaintenanceInput {
  readonly size: number;
  readonly markPrice: number;
  readonly maintenanceBps: number;
}

function finite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be finite`);
  }
}

function positive(name: string, value: number): void {
  finite(name, value);
  if (value <= 0) {
    throw new RangeError(`${name} must be positive`);
  }
}

function nonNegative(name: string, value: number): void {
  finite(name, value);
  if (value < 0) {
    throw new RangeError(`${name} must be zero or more`);
  }
}

function bps(name: string, value: number): void {
  nonNegative(name, value);
  if (value > 10_000) {
    throw new RangeError(`${name} must be at most 10000`);
  }
}

function ratio(name: string, value: number): void {
  positive(name, value);
  if (value > 1) {
    throw new RangeError(`${name} must be at most 1`);
  }
}

function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

function sideSign(side: Side): number {
  if (side !== 'long' && side !== 'short') {
    throw new RangeError('side must be long or short');
  }
  return side === 'long' ? 1 : -1;
}

/** The current mark for a skew. The curve is clamped, not unbounded. */
export function markPrice(input: MarkInput): number {
  positive('indexPrice', input.indexPrice);
  finite('skew', input.skew);
  positive('depth', input.depth);
  const maxSkewRatio = input.maxSkewRatio ?? 0.5;
  ratio('maxSkewRatio', maxSkewRatio);
  return input.indexPrice * (1 + clamp(input.skew / input.depth, -maxSkewRatio, maxSkewRatio));
}

/**
 * Price at which equity equals maintenance margin.
 *
 * Long: collateral + size * (mark - entry) = maintenance * size * mark.
 * Short: collateral + size * (mark - entry) = maintenance * |size| * mark.
 * Solving for the mark gives the expression below. A result at or below zero is
 * rejected: a liquidation at a negative price is a broken position, not a valid
 * one.
 */
export function liquidationPriceFor(input: LiquidationInput): number {
  finite('size', input.size);
  if (input.size === 0) {
    throw new RangeError('size must not be zero');
  }
  positive('entryPrice', input.entryPrice);
  positive('collateral', input.collateral);
  bps('maintenanceBps', input.maintenanceBps);
  if (input.maintenanceBps === 0 || input.maintenanceBps >= 10_000) {
    throw new RangeError('maintenanceBps must be between 0 and 10000');
  }
  const maintenance = input.maintenanceBps / 10_000;
  const numerator = input.collateral - input.size * input.entryPrice;
  const denominator =
    input.size > 0
      ? input.size * (maintenance - 1)
      : -input.size * (1 + maintenance);
  const price = numerator / denominator;
  if (!Number.isFinite(price) || price <= 0) {
    throw new RangeError('liquidation price is not positive');
  }
  return price;
}

/** Opens a position and returns its fill, fee, mark impact and liquidation. */
export function openQuote(input: OpenInput): OpenQuote {
  positive('indexPrice', input.indexPrice);
  finite('skew', input.skew);
  positive('depth', input.depth);
  positive('collateral', input.collateral);
  positive('leverage', input.leverage);
  bps('feeBps', input.feeBps);
  bps('maintenanceBps', input.maintenanceBps);
  const maxSkewRatio = input.maxSkewRatio ?? 0.5;
  ratio('maxSkewRatio', maxSkewRatio);
  const maxLeverage = input.maxLeverage ?? 5;
  positive('maxLeverage', maxLeverage);
  if (input.leverage > maxLeverage + 1e-9) {
    throw new RangeError(`leverage exceeds ${maxLeverage}x`);
  }

  const notional = input.collateral * input.leverage;
  const signedNotional = notional * sideSign(input.side);
  const newSkew = input.skew + signedNotional;
  const cap = input.depth * maxSkewRatio;
  if (Math.abs(newSkew) > cap + 1e-9) {
    throw new RangeError('skew cap exceeded');
  }

  const markBefore = markPrice({
    indexPrice: input.indexPrice,
    skew: input.skew,
    depth: input.depth,
    maxSkewRatio,
  });
  const markAfter = markPrice({
    indexPrice: input.indexPrice,
    skew: newSkew,
    depth: input.depth,
    maxSkewRatio,
  });
  const averageRatio = clamp(
    (input.skew + signedNotional / 2) / input.depth,
    -maxSkewRatio,
    maxSkewRatio,
  );
  const fillPrice = input.indexPrice * (1 + averageRatio);
  const size = signedNotional / fillPrice;
  const fee = notional * (input.feeBps / 10_000);
  const liquidationPrice = liquidationPriceFor({
    size,
    entryPrice: fillPrice,
    collateral: input.collateral,
    maintenanceBps: input.maintenanceBps,
  });

  return {
    side: input.side,
    collateral: input.collateral,
    leverage: input.leverage,
    notional,
    fee,
    fillPrice,
    markBefore,
    markAfter,
    size,
    newSkew,
    liquidationPrice,
    immediatePnl: size * (markAfter - fillPrice),
  };
}

/**
 * Hourly funding rate from the premium.
 *
 * A positive premium means the mark is above the index, so longs pay. The raw
 * rate is the premium annualised through a day, clamped to the configured cap.
 */
export function fundingRate(input: {
  readonly markPrice: number;
  readonly indexPrice: number;
  readonly capPerHour: number;
}): number {
  positive('markPrice', input.markPrice);
  positive('indexPrice', input.indexPrice);
  nonNegative('capPerHour', input.capPerHour);
  const premium = (input.markPrice - input.indexPrice) / input.indexPrice;
  return clamp(premium * 24, -input.capPerHour, input.capPerHour);
}

/**
 * Funding for a position over a period.
 *
 * Positive means the long pays; negative means the long receives (and the short
 * pays). A short position's payment is the negative of a long's for the same
 * notional.
 */
export function fundingPayment(input: {
  readonly size: number;
  readonly markPrice: number;
  readonly ratePerHour: number;
  readonly hours: number;
}): number {
  finite('size', input.size);
  positive('markPrice', input.markPrice);
  finite('ratePerHour', input.ratePerHour);
  nonNegative('hours', input.hours);
  const sign = Math.sign(input.size);
  if (sign === 0) return 0;
  return Math.abs(input.size) * input.markPrice * input.ratePerHour * input.hours * sign;
}

/**
 * The cumulative funding index for one market.
 *
 * The index is the sum of the hourly rates the market has charged, so a
 * position remembers the index it opened at and owes the difference. Charging
 * the whole holding period at the closing rate instead would price a quiet
 * morning at whatever the market happens to look like at exit, and a trader who
 * closes during a spike would pay the spike for hours they never held.
 */
export function accrueFunding(input: {
  readonly index: number;
  readonly ratePerHour: number;
  readonly hours: number;
}): number {
  finite('index', input.index);
  finite('ratePerHour', input.ratePerHour);
  nonNegative('hours', input.hours);
  return input.index + input.ratePerHour * input.hours;
}

/**
 * Funding owed between two index readings.
 *
 * Positive means the holder pays. The mark is the notional basis: a long pays
 * its size times the mark times the index change, and a short's signed size
 * makes the same expression come out negative, so the receiving side is not a
 * special case.
 */
export function fundingFromIndex(input: {
  readonly index: number;
  readonly entryIndex: number;
  readonly size: number;
  readonly markPrice: number;
}): number {
  finite('index', input.index);
  finite('entryIndex', input.entryIndex);
  finite('size', input.size);
  positive('markPrice', input.markPrice);
  return input.size * input.markPrice * (input.index - input.entryIndex);
}

/** Mark-to-market PnL for a signed size. */
export function positionPnl(input: {
  readonly size: number;
  readonly entryPrice: number;
  readonly markPrice: number;
}): number {
  finite('size', input.size);
  positive('entryPrice', input.entryPrice);
  positive('markPrice', input.markPrice);
  return input.size * (input.markPrice - input.entryPrice);
}

/** Collateral plus PnL minus accrued funding. */
export function equityAt(input: EquityInput): number {
  finite('size', input.size);
  positive('entryPrice', input.entryPrice);
  positive('collateral', input.collateral);
  positive('markPrice', input.markPrice);
  finite('fundingPaid', input.fundingPaid);
  return (
    input.collateral +
    positionPnl({
      size: input.size,
      entryPrice: input.entryPrice,
      markPrice: input.markPrice,
    }) -
    input.fundingPaid
  );
}

/** Maintenance margin value at a mark. */
export function maintenanceMargin(input: MaintenanceInput): number {
  finite('size', input.size);
  positive('markPrice', input.markPrice);
  bps('maintenanceBps', input.maintenanceBps);
  return Math.abs(input.size) * input.markPrice * (input.maintenanceBps / 10_000);
}

export function isLiquidatable(
  input: EquityInput & { readonly maintenanceBps: number },
): boolean {
  return (
    equityAt(input) <=
    maintenanceMargin({
      size: input.size,
      markPrice: input.markPrice,
      maintenanceBps: input.maintenanceBps,
    })
  );
}

/** Closes a position at the vAMM fill and returns the realised result. */
export function closeQuote(input: CloseInput): CloseQuote {
  positive('indexPrice', input.indexPrice);
  finite('skew', input.skew);
  positive('depth', input.depth);
  bps('feeBps', input.feeBps);
  const maxSkewRatio = input.maxSkewRatio ?? 0.5;
  ratio('maxSkewRatio', maxSkewRatio);
  const { size, entryPrice, fundingPaid } = input.position;
  finite('size', size);
  if (size === 0) {
    throw new RangeError('size must not be zero');
  }
  positive('entryPrice', entryPrice);
  finite('fundingPaid', fundingPaid);

  const markBefore = markPrice({
    indexPrice: input.indexPrice,
    skew: input.skew,
    depth: input.depth,
    maxSkewRatio,
  });
  const closeNotional = Math.abs(size) * markBefore;
  const signedCloseNotional = size > 0 ? -closeNotional : closeNotional;
  const newSkew = input.skew + signedCloseNotional;
  const cap = input.depth * maxSkewRatio;
  if (Math.abs(newSkew) > cap + 1e-9) {
    throw new RangeError('skew cap exceeded');
  }
  const markAfter = markPrice({
    indexPrice: input.indexPrice,
    skew: newSkew,
    depth: input.depth,
    maxSkewRatio,
  });
  const averageRatio = clamp(
    (input.skew + signedCloseNotional / 2) / input.depth,
    -maxSkewRatio,
    maxSkewRatio,
  );
  const fillPrice = input.indexPrice * (1 + averageRatio);
  const pnl = positionPnl({ size, entryPrice, markPrice: fillPrice });
  const fee = Math.abs(size) * fillPrice * (input.feeBps / 10_000);
  const net = pnl - fee - fundingPaid;

  return {
    fillPrice,
    markBefore,
    markAfter,
    pnl,
    fee,
    funding: fundingPaid,
    net,
    newSkew,
  };
}
