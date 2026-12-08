/**
 * The attention perp ledger.
 *
 * A position is filled against the signed tape tick the browser relays, not a
 * price the browser chooses. The tick is verified against the publisher key and
 * a freshness window before any money moves. Skew is global per entity and is
 * changed under a row lock inside the same transaction as the fill, so two
 * requests cannot fill against the same market state.
 *
 * Margin is held by pulse-vault when a MarginBinder is supplied: the service
 * locks a position's collateral on open and settles it on close. The Postgres
 * balance path below remains only for the stub-database tests. The service
 * does not start a desk without a vault, so there is no demo fallback in a
 * deploy.
 *
 * Funding accrues through a per-market index, so a position pays for the hours
 * it actually held. A position that falls through maintenance margin is closed
 * by the sweep at the next verified tick rather than being left under water
 * until its holder chooses to close it.
 */

import type { Pool, PoolClient } from 'pg';
import { canonicalJson } from '@pulse/index-core/snapshot.ts';
import { verifyAttestation, type Attestation } from '@pulse/index-core/attestation.ts';
import {
  accrueFunding,
  closeQuote,
  fundingFromIndex,
  fundingRate,
  isLiquidatable,
  markPrice,
  openQuote,
} from '@pulse/perp-core';

/** Public publisher key of the tape. Override with PULSE_TAPE_PUBLIC_KEY. */
const DEFAULT_TAPE_PUBLIC_KEY = 'BDFyypNLd5eGdxSjtCUGasgjZm1MFU6WBAbpt1c6ncmc';

export interface PerpConfig {
  readonly tapePublicKey: string;
  readonly tickMaxAgeSec: number;
  readonly depth: number;
  readonly feeBps: number;
  readonly maintenanceBps: number;
  readonly maxLeverage: number;
  readonly fundingCapPerHour: number;
  /** Test-only seed for the stub database; a vault desk ignores it. */
  readonly demoBalance: number;
  readonly maxCollateral: number;
  /** Cap on open notional per side, per entity. USDC. */
  readonly maxOpenInterest: number;
}

export type PerpSide = 'long' | 'short';

export interface PerpOpenInput {
  readonly entityId: string;
  readonly side: PerpSide;
  readonly collateral: number;
  readonly leverage: number;
}

interface PositionRow {
  readonly id: string;
  readonly user_id: string;
  readonly entity_id: string;
  readonly side: PerpSide;
  readonly size: string;
  readonly entry_price: string;
  readonly collateral: string;
  readonly leverage: string;
  readonly open_fee: string;
  readonly funding_paid: string;
  readonly funding_index: string;
  readonly opened_at: Date;
}

/** A position joined with its market, which is what the account view needs. */
interface AccountPositionRow extends PositionRow {
  readonly skew: string;
  readonly market_funding_index: string;
}

/** The mutable half of a market row, accrued in place inside a transaction. */
interface MarketState {
  skew: number;
  fundingIndex: number;
}

export interface PerpPositionView {
  readonly id: number;
  readonly entityId: string;
  readonly side: PerpSide;
  readonly size: number;
  readonly entryPrice: number;
  readonly collateral: number;
  readonly leverage: number;
  readonly fundingPaid: number;
  /** The market's funding index now, so the reader can price what is owed. */
  readonly fundingIndex: number;
  /** The index this position opened at. */
  readonly fundingIndexEntry: number;
  readonly openedAt: string;
  readonly skew: number;
}

export interface PerpAccount {
  readonly balance: number;
  readonly positions: readonly PerpPositionView[];
  readonly config: {
    readonly depth: number;
    readonly feeBps: number;
    readonly maintenanceBps: number;
    readonly maxLeverage: number;
    readonly fundingCapPerHour: number;
    readonly maxCollateral: number;
    readonly maxOpenInterest: number;
  };
}

export interface PerpQuoteResult {
  readonly quote: {
    readonly side: PerpSide;
    readonly collateral: number;
    readonly leverage: number;
    readonly notional: number;
    readonly fee: number;
    readonly fillPrice: number;
    readonly markBefore: number;
    readonly markAfter: number;
    readonly size: number;
    readonly liquidationPrice: number;
    readonly newSkew: number;
    readonly fundingRatePerHour: number;
  };
  readonly balance: number;
}

export interface PerpOpenResult extends PerpQuoteResult {
  readonly positionId: number;
  /** The escrow lock transaction, absent when the open wrote no new receipt. */
  readonly lockSignature?: string;
}

export interface PerpCloseResult {
  readonly positionId: number;
  readonly fillPrice: number;
  readonly pnl: number;
  readonly fee: number;
  readonly funding: number;
  readonly net: number;
  readonly credit: number;
  readonly balance: number;
}

export interface PerpLimits {
  readonly maxCollateral: number;
  readonly maxLeverage: number;
  readonly maxOpenInterest: number;
}

/** A signed tick relayed by the browser, checked before a sweep acts on it. */
export interface SweepTick {
  readonly entityId: string;
  readonly tick: unknown;
}

export interface PerpLiquidation {
  readonly positionId: number;
  readonly entityId: string;
  readonly side: PerpSide;
  readonly fillPrice: number;
  readonly funding: number;
  readonly credit: number;
}

export interface PerpSweepResult {
  readonly liquidated: readonly PerpLiquidation[];
  readonly balance: number;
}

/// The perp calls these when margin is escrowed instead of a database balance.
/// `key` is the position id, which is also the on-chain receipt key.
export interface MarginBinder {
  free(userId: string): Promise<number>;
  /** Returns the lock transaction signature, empty if the receipt already existed. */
  lock(userId: string, key: number, amount: number): Promise<string>;
  /** Returns the net result stored on the receipt, which a retry must reuse. */
  settle(userId: string, key: number, pnl: number): Promise<number>;
}

export interface PerpDesk {
  readonly limits: PerpLimits;
  verifyTick(value: unknown, entityId: string): TapeTick;
  account(userId: string): Promise<PerpAccount>;
  quote(userId: string, input: PerpOpenInput, indexPrice: number): Promise<PerpQuoteResult>;
  open(userId: string, input: PerpOpenInput, indexPrice: number): Promise<PerpOpenResult>;
  close(
    userId: string,
    positionId: number,
    entityId: string,
    indexPrice: number,
  ): Promise<PerpCloseResult>;
  sweep(userId: string, ticks: readonly SweepTick[]): Promise<PerpSweepResult>;
}

/**
 * Settings are read once at module load. The depth and caps are not market
 * inputs; they are the market's fixed terms and every quote uses them.
 */
export function perpConfigFromEnv(env: NodeJS.ProcessEnv): PerpConfig {
  const number = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${name} must be between ${min} and ${max}`);
    }
    return value;
  };
  const key = env.PULSE_TAPE_PUBLIC_KEY?.trim();
  return {
    tapePublicKey: key === undefined || key === '' ? DEFAULT_TAPE_PUBLIC_KEY : key,
    tickMaxAgeSec: number('PULSE_TAPE_MAX_AGE_SEC', 180, 30, 3600),
    depth: number('PULSE_PERP_DEPTH', 2500, 100, 1_000_000),
    feeBps: number('PULSE_PERP_FEE_BPS', 10, 0, 500),
    maintenanceBps: number('PULSE_PERP_MAINTENANCE_BPS', 500, 50, 2_000),
    maxLeverage: number('PULSE_PERP_MAX_LEVERAGE', 5, 1, 20),
    fundingCapPerHour: number('PULSE_PERP_FUNDING_CAP', 0.005, 0, 1),
    demoBalance: number('PULSE_PERP_DEMO_BALANCE', 1_000, 0, 1_000_000),
    maxCollateral: number('PULSE_PERP_MAX_COLLATERAL', 250, 1, 100_000),
    maxOpenInterest: number('PULSE_PERP_MAX_OI', 5_000, 100, 1_000_000),
  };
}

/** The tick fields the perp uses. The signature covers the whole object. */
/** One missed daily publish is tolerated; two pause new risk. Index-service policy. */
export const ANCHOR_MAX_AGE_HOURS = 48;

/** A longer funding gap is downtime, not market time, so it is not charged. */
export const FUNDING_MAX_STEP_HOURS = 24;

export interface TapeTick {
  readonly schema: string;
  readonly entityId: string;
  readonly label: string;
  readonly at: string;
  readonly windowSec: number;
  readonly indexPrice: number;
  readonly score: number;
  readonly status: string;
  readonly policyHash: string;
  [key: string]: unknown;
}

export interface SignedTapeTick {
  readonly tick: TapeTick;
  readonly attestation: Attestation | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/**
 * Verifies a relayed tick before it can price a fill.
 *
 * The browser may relay the tick but cannot forge it: the canonical bytes are
 * signed by the publisher key pinned in the service, and the timestamp must be
 * inside the freshness window on the service's clock. A stale tick is refused
 * rather than treated as the current price.
 */
export function verifyTapeTick(
  value: unknown,
  entityId: string,
  config: PerpConfig,
  now: Date = new Date(),
): TapeTick {
  const wrapper = record(value);
  const tick = record(wrapper?.['tick']);
  const attestation = wrapper?.['attestation'] as Attestation | null | undefined;
  if (tick === null) throw new Error('the tape tick is missing');
  if (tick['schema'] !== 'pulse.attention-tick/1') throw new Error('the tape tick schema is unknown');
  if (tick['entityId'] !== entityId) throw new Error('the tape tick is for another entity');
  if (typeof tick['at'] !== 'string') throw new Error('the tape tick has no timestamp');
  const at = Date.parse(tick['at']);
  if (!Number.isFinite(at)) throw new Error('the tape tick timestamp is invalid');
  const ageSec = (now.getTime() - at) / 1000;
  if (ageSec > config.tickMaxAgeSec) throw new Error('the tape tick is stale');
  if (ageSec < -30) throw new Error('the tape tick is from the future');
  const indexPrice = tick['indexPrice'];
  if (typeof indexPrice !== 'number' || !Number.isFinite(indexPrice) || indexPrice <= 0) {
    throw new Error('the tape tick has no index price');
  }
  if (indexPrice > 10_000) throw new Error('the tape index price is out of range');
  const anchor = tick['anchor'];
  if (anchor !== undefined && anchor !== null) {
    if (typeof anchor !== 'object') throw new Error('the tape anchor is malformed');
    const fields = anchor as Record<string, unknown>;
    const anchorScore = fields['score'];
    const ageHours = fields['ageHours'];
    if (
      typeof anchorScore !== 'number' ||
      !Number.isFinite(anchorScore) ||
      anchorScore < 0 ||
      anchorScore > 100
    ) {
      throw new Error('the tape anchor score is out of range');
    }
    if (typeof ageHours !== 'number' || !Number.isFinite(ageHours) || ageHours < 0) {
      throw new Error('the tape anchor age is invalid');
    }
    // Enforced here as well as in the publisher: the wallet is the last place a
    // stale level can be turned into a fill, so it does not inherit trust.
    if (ageHours > ANCHOR_MAX_AGE_HOURS) throw new Error('the tape anchor is stale');
  }
  if (attestation === null || attestation === undefined) {
    throw new Error('the tape tick is unsigned');
  }
  if (attestation.publicKey !== config.tapePublicKey) {
    throw new Error('the tape tick was signed by another publisher');
  }
  const payload = Buffer.from(canonicalJson(tick), 'utf8');
  if (!verifyAttestation(payload, attestation)) {
    throw new Error('the tape tick signature does not verify');
  }
  return tick as unknown as TapeTick;
}

function toNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error('the perp ledger holds a non-numeric value');
  return parsed;
}

export class PerpLedger implements PerpDesk {
  private readonly pool: Pool;
  private readonly config: PerpConfig;
  private readonly margin: MarginBinder | undefined;

  constructor(pool: Pool, config: PerpConfig, margin?: MarginBinder) {
    this.pool = pool;
    this.config = config;
    this.margin = margin;
  }

  get limits(): PerpLimits {
    return {
      maxCollateral: this.config.maxCollateral,
      maxLeverage: this.config.maxLeverage,
      maxOpenInterest: this.config.maxOpenInterest,
    };
  }

  verifyTick(value: unknown, entityId: string): TapeTick {
    return verifyTapeTick(value, entityId, this.config);
  }

  async account(userId: string): Promise<PerpAccount> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const balance = await this.ensureAccount(client, userId);
      const result = await client.query<AccountPositionRow>(
        `SELECT p.id, p.entity_id, p.side, p.size, p.entry_price, p.collateral,
                p.leverage, p.open_fee, p.funding_paid, p.funding_index, p.opened_at, m.skew,
                m.funding_index AS market_funding_index
           FROM pulse_perp_positions p
           JOIN pulse_perp_markets m ON m.entity_id = p.entity_id
          WHERE p.user_id = $1 AND p.closed_at IS NULL
          ORDER BY p.opened_at DESC, p.id DESC`,
        [userId],
      );
      await client.query('COMMIT');
      return {
        balance,
        positions: result.rows.map((row) => this.toPosition(row)),
        config: {
          depth: this.config.depth,
          feeBps: this.config.feeBps,
          maintenanceBps: this.config.maintenanceBps,
          maxLeverage: this.config.maxLeverage,
          fundingCapPerHour: this.config.fundingCapPerHour,
          maxCollateral: this.config.maxCollateral,
          maxOpenInterest: this.config.maxOpenInterest,
        },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async quote(
    userId: string,
    input: PerpOpenInput,
    indexPrice: number,
  ): Promise<PerpQuoteResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const balance = await this.ensureAccount(client, userId);
      const market = await this.marketFor(client, input.entityId, indexPrice);
      const quote = openQuote({
        indexPrice,
        skew: market.skew,
        depth: this.config.depth,
        side: input.side,
        collateral: input.collateral,
        leverage: input.leverage,
        feeBps: this.config.feeBps,
        maintenanceBps: this.config.maintenanceBps,
        maxLeverage: this.config.maxLeverage,
      });
      await client.query('COMMIT');
      return {
        quote: {
          side: quote.side,
          collateral: quote.collateral,
          leverage: quote.leverage,
          notional: quote.notional,
          fee: quote.fee,
          fillPrice: quote.fillPrice,
          markBefore: quote.markBefore,
          markAfter: quote.markAfter,
          size: quote.size,
          liquidationPrice: quote.liquidationPrice,
          newSkew: quote.newSkew,
          fundingRatePerHour: fundingRate({
            markPrice: quote.markAfter,
            indexPrice,
            capPerHour: this.config.fundingCapPerHour,
          }),
        },
        balance,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async open(
    userId: string,
    input: PerpOpenInput,
    indexPrice: number,
  ): Promise<PerpOpenResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const balance = await this.ensureAccount(client, userId);
      const market = await this.marketFor(client, input.entityId, indexPrice);
      const quote = openQuote({
        indexPrice,
        skew: market.skew,
        depth: this.config.depth,
        side: input.side,
        collateral: input.collateral,
        leverage: input.leverage,
        feeBps: this.config.feeBps,
        maintenanceBps: this.config.maintenanceBps,
        maxLeverage: this.config.maxLeverage,
      });
      const cost = input.collateral + quote.fee;
      if (cost > balance + 1e-9) {
        throw new Error('the perp margin balance does not cover this collateral and fee');
      }
      const sideOpen = await this.openInterest(client, input.entityId, input.side);
      if (sideOpen + quote.notional > this.config.maxOpenInterest + 1e-9) {
        throw new Error('this side of the perp market is at its open interest cap');
      }
      const opened = await client.query<{ id: string }>(
        `INSERT INTO pulse_perp_positions
           (user_id, entity_id, side, size, entry_price, collateral, leverage,
            open_fee, funding_paid, funding_index)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9)
         RETURNING id`,
        [
          userId,
          input.entityId,
          input.side,
          quote.size,
          quote.fillPrice,
          input.collateral,
          input.leverage,
          quote.fee,
          market.fundingIndex,
        ],
      );
      const id = opened.rows[0]?.id;
      if (id === undefined) throw new Error('the perp position was not written');
      await client.query(
        `INSERT INTO pulse_perp_fills
           (position_id, user_id, entity_id, kind, side, size, price, fee, funding, net)
         VALUES ($1, $2, $3, 'open', $4, $5, $6, $7, 0, $8)`,
        [id, userId, input.entityId, input.side, quote.size, quote.fillPrice, quote.fee, -cost],
      );
      await client.query(
        'UPDATE pulse_perp_markets SET skew = $2, updated_at = now() WHERE entity_id = $1',
        [input.entityId, quote.newSkew],
      );
      let lockSignature: string | undefined;
      if (this.margin !== undefined) {
        // The receipt covers the collateral and the open fee, so a close can
        // charge both without a second transfer. The insert is not committed
        // yet: a crash here leaves an orphan receipt with this id, which the
        // reconciliation pass settles back to free.
        lockSignature = await this.margin.lock(userId, Number(id), cost);
      } else {
        await client.query('UPDATE pulse_perp_accounts SET balance = balance - $2 WHERE user_id = $1', [
          userId,
          cost,
        ]);
      }
      await client.query('COMMIT');
      return {
        positionId: Number(id),
        ...(lockSignature ? { lockSignature } : {}),
        quote: {
          side: quote.side,
          collateral: quote.collateral,
          leverage: quote.leverage,
          notional: quote.notional,
          fee: quote.fee,
          fillPrice: quote.fillPrice,
          markBefore: quote.markBefore,
          markAfter: quote.markAfter,
          size: quote.size,
          liquidationPrice: quote.liquidationPrice,
          newSkew: quote.newSkew,
          fundingRatePerHour: fundingRate({
            markPrice: quote.markAfter,
            indexPrice,
            capPerHour: this.config.fundingCapPerHour,
          }),
        },
        balance: balance - cost,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async close(
    userId: string,
    positionId: number,
    entityId: string,
    indexPrice: number,
  ): Promise<PerpCloseResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const balance = await this.ensureAccount(client, userId);
      // Market first, always: the sweep locks the same rows in this order, so a
      // close and a sweep on one entity cannot deadlock against each other.
      const market = await this.marketFor(client, entityId, indexPrice);
      const position = await this.lockPosition(client, positionId, userId, entityId);
      if (position === null) throw new Error('that perp position is not open');
      const settled = await this.settle({
        client,
        position,
        market,
        indexPrice,
        kind: 'close',
        userId,
      });
      await client.query('COMMIT');
      return {
        positionId,
        fillPrice: settled.fillPrice,
        pnl: settled.pnl,
        fee: settled.fee,
        funding: settled.funding,
        net: settled.net,
        credit: settled.credit,
        balance: balance + settled.credit,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  /**
   * Closes every liquidatable position for the relayed ticks.
   *
   * Ticks are verified before the transaction opens: a forged price never
   * reaches the ledger, and a signature check never holds a row lock. Entities
   * are swept in sorted order so two concurrent sweeps take the same locks in
   * the same order. A market's funding is accrued even when nothing on it is
   * liquidatable, because the market's clock moves with trading, not with any
   * one holder's attention.
   */
  async sweep(userId: string, ticks: readonly SweepTick[]): Promise<PerpSweepResult> {
    const prices = this.pricesFrom(ticks);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const balance = await this.ensureAccount(client, userId);
      const liquidated: PerpLiquidation[] = [];
      let credited = 0;
      for (const entityId of [...prices.keys()].sort()) {
        const indexPrice = prices.get(entityId);
        if (indexPrice === undefined) continue;
        const market = await this.marketFor(client, entityId, indexPrice);
        for (const position of await this.openPositions(client, userId, entityId)) {
          if (!this.isUnderwater(position, market, indexPrice)) continue;
          const settled = await this.settle({
            client,
            position,
            market,
            indexPrice,
            kind: 'liquidation',
            userId,
          });
          credited += settled.credit;
          liquidated.push({
            positionId: Number(position.id),
            entityId,
            side: position.side,
            fillPrice: settled.fillPrice,
            funding: settled.funding,
            credit: settled.credit,
          });
        }
      }
      await client.query('COMMIT');
      return { liquidated, balance: balance + credited };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private pricesFrom(ticks: readonly SweepTick[]): Map<string, number> {
    const prices = new Map<string, number>();
    for (const entry of ticks) {
      if (prices.has(entry.entityId)) continue;
      prices.set(entry.entityId, this.verifyTick(entry.tick, entry.entityId).indexPrice);
    }
    return prices;
  }

  private async ensureAccount(client: PoolClient, userId: string): Promise<number> {
    if (this.margin !== undefined) return this.margin.free(userId);
    await client.query(
      `INSERT INTO pulse_perp_accounts (user_id, balance)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, this.config.demoBalance],
    );
    const result = await client.query<{ balance: string }>(
      'SELECT balance FROM pulse_perp_accounts WHERE user_id = $1 FOR UPDATE',
      [userId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('the perp margin account was not readable');
    return toNumber(row.balance);
  }

  /**
   * Locks a market and brings its funding index up to now.
   *
   * The index moves only when somebody touches the market, so the hours since
   * the last touch are charged at the rate that applied then rather than at the
   * rate at exit. A gap longer than a day is treated as downtime rather than
   * market time: a week offline should not hand a holder a week of charges at
   * whatever premium was last observed.
   */
  private async marketFor(
    client: PoolClient,
    entityId: string,
    indexPrice: number,
  ): Promise<MarketState> {
    await client.query(
      `INSERT INTO pulse_perp_markets (entity_id, skew)
       VALUES ($1, 0)
       ON CONFLICT (entity_id) DO NOTHING`,
      [entityId],
    );
    const result = await client.query<{ skew: string; funding_index: string; hours: string }>(
      `SELECT skew, funding_index,
              GREATEST(0, EXTRACT(EPOCH FROM (now() - funding_at)) / 3600) AS hours
         FROM pulse_perp_markets
        WHERE entity_id = $1
        FOR UPDATE`,
      [entityId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('the perp market was not readable');
    const skew = toNumber(row.skew);
    const elapsed = Math.min(FUNDING_MAX_STEP_HOURS, toNumber(row.hours));
    if (elapsed <= 0) return { skew, fundingIndex: toNumber(row.funding_index) };
    const rate = fundingRate({
      markPrice: markPrice({ indexPrice, skew, depth: this.config.depth }),
      indexPrice,
      capPerHour: this.config.fundingCapPerHour,
    });
    const fundingIndex = accrueFunding({
      index: toNumber(row.funding_index),
      ratePerHour: rate,
      hours: elapsed,
    });
    await client.query(
      `UPDATE pulse_perp_markets
          SET funding_index = $2, funding_at = now(), updated_at = now()
        WHERE entity_id = $1`,
      [entityId, fundingIndex],
    );
    return { skew, fundingIndex };
  }

  /** Open notional on one side of one entity. Sizes are signed, so the side
   *  filter is what keeps a short from cancelling a long in the sum. */
  private async openInterest(
    client: PoolClient,
    entityId: string,
    side: PerpSide,
  ): Promise<number> {
    const result = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(size * entry_price), 0) AS total
         FROM pulse_perp_positions
        WHERE entity_id = $1 AND side = $2 AND closed_at IS NULL`,
      [entityId, side],
    );
    return toNumber(result.rows[0]?.total ?? '0');
  }

  private async lockPosition(
    client: PoolClient,
    positionId: number,
    userId: string,
    entityId: string,
  ): Promise<PositionRow | null> {
    const result = await client.query<PositionRow>(
      `SELECT id, user_id, entity_id, side, size, entry_price, collateral, leverage,
              open_fee, funding_paid, funding_index, opened_at
         FROM pulse_perp_positions
        WHERE id = $1 AND user_id = $2 AND entity_id = $3 AND closed_at IS NULL
        FOR UPDATE`,
      [positionId, userId, entityId],
    );
    return result.rows[0] ?? null;
  }

  private async openPositions(
    client: PoolClient,
    userId: string,
    entityId: string,
  ): Promise<readonly PositionRow[]> {
    const result = await client.query<PositionRow>(
      `SELECT id, user_id, entity_id, side, size, entry_price, collateral, leverage,
              open_fee, funding_paid, funding_index, opened_at
         FROM pulse_perp_positions
        WHERE user_id = $1 AND entity_id = $2 AND closed_at IS NULL
        ORDER BY id
        FOR UPDATE`,
      [userId, entityId],
    );
    return result.rows;
  }

  /** Funding the position owes at a mark, including what it already settled. */
  private fundingOwed(position: PositionRow, market: MarketState, markPriceNow: number): number {
    return (
      toNumber(position.funding_paid) +
      fundingFromIndex({
        index: market.fundingIndex,
        entryIndex: toNumber(position.funding_index),
        size: toNumber(position.size),
        markPrice: markPriceNow,
      })
    );
  }

  private isUnderwater(
    position: PositionRow,
    market: MarketState,
    indexPrice: number,
  ): boolean {
    const mark = markPrice({ indexPrice, skew: market.skew, depth: this.config.depth });
    return isLiquidatable({
      size: toNumber(position.size),
      entryPrice: toNumber(position.entry_price),
      collateral: toNumber(position.collateral),
      markPrice: mark,
      fundingPaid: this.fundingOwed(position, market, mark),
      maintenanceBps: this.config.maintenanceBps,
    });
  }

  /**
   * Closes one position at the vAMM fill and writes the four rows that record
   * it. A close and a liquidation differ only in the fill kind.
   */
  private async settle(input: {
    readonly client: PoolClient;
    readonly position: PositionRow;
    readonly market: MarketState;
    readonly indexPrice: number;
    readonly kind: 'close' | 'liquidation';
    readonly userId: string;
  }): Promise<{
    readonly fillPrice: number;
    readonly pnl: number;
    readonly fee: number;
    readonly funding: number;
    readonly net: number;
    readonly credit: number;
  }> {
    const { client, position, market, indexPrice, userId } = input;
    const size = toNumber(position.size);
    const markBefore = markPrice({ indexPrice, skew: market.skew, depth: this.config.depth });
    const funding = this.fundingOwed(position, market, markBefore);
    const quote = closeQuote({
      indexPrice,
      skew: market.skew,
      depth: this.config.depth,
      position: { size, entryPrice: toNumber(position.entry_price), fundingPaid: funding },
      feeBps: this.config.feeBps,
    });
    const collateral = toNumber(position.collateral);
    const openFee = toNumber(position.open_fee);
    const receiptNet = this.margin === undefined ? null : await this.margin.settle(
      userId,
      Number(position.id),
      quote.net - openFee,
    );
    // The receipt holds collateral plus the open fee, so the credit basis is
    // that sum when the vault settles. In database mode the open fee was
    // already debited at open, and the basis is the collateral alone.
    const basis = this.margin === undefined ? collateral : collateral + openFee;
    const net = receiptNet ?? quote.net;
    const credit = Math.max(0, basis + net);
    await client.query(
      `UPDATE pulse_perp_positions
          SET closed_at = now(), exit_price = $2, realized = $3,
              funding_paid = $4, close_fee = $5
        WHERE id = $1`,
      [position.id, quote.fillPrice, credit - collateral, funding, quote.fee],
    );
    await client.query(
      `INSERT INTO pulse_perp_fills
         (position_id, user_id, entity_id, kind, side, size, price, fee, funding, net)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        position.id,
        userId,
        position.entity_id,
        input.kind,
        position.side,
        size,
        quote.fillPrice,
        quote.fee,
        funding,
        credit - collateral,
      ],
    );
    await client.query(
      'UPDATE pulse_perp_markets SET skew = $2, updated_at = now() WHERE entity_id = $1',
      [position.entity_id, quote.newSkew],
    );
    if (this.margin === undefined) {
      await client.query('UPDATE pulse_perp_accounts SET balance = balance + $2 WHERE user_id = $1', [
        userId,
        credit,
      ]);
    }
    // The next settle in the same sweep must price against the skew this one
    // left behind, not the one the market had when the sweep started.
    market.skew = quote.newSkew;
    return {
      fillPrice: quote.fillPrice,
      pnl: quote.pnl,
      fee: quote.fee,
      funding: quote.funding,
      net,
      credit,
    };
  }

  private toPosition(row: AccountPositionRow): PerpPositionView {
    return {
      id: Number(row.id),
      entityId: row.entity_id,
      side: row.side,
      size: toNumber(row.size),
      entryPrice: toNumber(row.entry_price),
      collateral: toNumber(row.collateral),
      leverage: toNumber(row.leverage),
      fundingPaid: toNumber(row.funding_paid),
      fundingIndex: toNumber(row.market_funding_index),
      fundingIndexEntry: toNumber(row.funding_index),
      openedAt: row.opened_at.toISOString(),
      skew: toNumber(row.skew),
    };
  }
}
