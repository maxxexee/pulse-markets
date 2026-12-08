import { Keypair } from '@solana/web3.js';
import type { Pool } from 'pg';
import { open, seal, WalletKeyError, type SealedSecret } from './crypto.ts';

/** One account's wallet as the service uses it, never as it stores it. */
export interface StoredWallet {
  readonly address: string;
  readonly secretKey: Uint8Array;
  readonly fundedAt: string | null;
}

interface WalletRow {
  readonly address: string;
  readonly secret_ciphertext: Buffer;
  readonly secret_iv: Buffer;
  readonly secret_tag: Buffer;
  readonly funded_at: Date | null;
}

const COLUMNS = 'address, secret_ciphertext, secret_iv, secret_tag, funded_at';
/** A crashed provision must not block retries forever. */
const FUNDING_CLAIM_MINUTES = 2;

/** One filled trade, as the public pulse book shows it. */
export interface StakeRecord {
  readonly vault: string;
  readonly address: string;
  readonly role: 'trader' | 'agent';
  readonly side: 'yes' | 'no';
  readonly amountBase: bigint;
  readonly decimals: number;
  readonly signature: string;
  readonly note: string;
}

export interface StakeView {
  readonly vault: string;
  readonly address: string;
  readonly role: 'trader' | 'agent';
  readonly side: 'yes' | 'no';
  readonly amount: number;
  readonly signature: string;
  readonly note: string;
  readonly at: string;
}

interface StakeRow {
  readonly vault: string;
  readonly address: string;
  readonly role: 'trader' | 'agent';
  readonly side: 'yes' | 'no';
  readonly amount_base: string;
  readonly decimals: number;
  readonly signature: string;
  readonly note: string;
  readonly created_at: Date;
}

/**
 * Creates the tables the service signs against.
 *
 * A fresh database has to work before the first request, and a deploy that
 * forgets to run schema.sql must not take the stake route down. The statements
 * are idempotent. Keep them in step with schema.sql.
 */
export async function ensureSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pulse_wallets (
      user_id text PRIMARY KEY,
      address text NOT NULL UNIQUE,
      secret_ciphertext bytea NOT NULL,
      secret_iv bytea NOT NULL,
      secret_tag bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      funding_started_at timestamptz,
      funded_at timestamptz
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pulse_stakes (
      id bigserial PRIMARY KEY,
      vault text NOT NULL,
      address text NOT NULL,
      role text NOT NULL CHECK (role IN ('trader', 'agent')),
      side text NOT NULL CHECK (side IN ('yes', 'no')),
      amount_base bigint NOT NULL,
      decimals smallint NOT NULL,
      signature text NOT NULL UNIQUE,
      note text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
  await pool.query(
    'CREATE INDEX IF NOT EXISTS pulse_stakes_by_vault ON pulse_stakes (vault, created_at DESC)',
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pulse_login_nonces (
      nonce text PRIMARY KEY,
      expires_at timestamptz NOT NULL
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pulse_perp_accounts (
      user_id text PRIMARY KEY,
      balance numeric(20, 6) NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pulse_perp_markets (
      entity_id text PRIMARY KEY,
      skew numeric(20, 8) NOT NULL DEFAULT 0,
      funding_index numeric(24, 12) NOT NULL DEFAULT 0,
      funding_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pulse_perp_positions (
      id bigserial PRIMARY KEY,
      user_id text NOT NULL,
      entity_id text NOT NULL,
      side text NOT NULL CHECK (side IN ('long', 'short')),
      size numeric(20, 8) NOT NULL,
      entry_price numeric(20, 8) NOT NULL,
      collateral numeric(20, 6) NOT NULL,
      leverage numeric(10, 4) NOT NULL,
      open_fee numeric(20, 6) NOT NULL DEFAULT 0,
      funding_paid numeric(20, 6) NOT NULL DEFAULT 0,
      funding_index numeric(24, 12) NOT NULL DEFAULT 0,
      opened_at timestamptz NOT NULL DEFAULT now(),
      closed_at timestamptz,
      exit_price numeric(20, 8),
      realized numeric(20, 6),
      close_fee numeric(20, 6)
    )`);
  await pool.query(
    'CREATE INDEX IF NOT EXISTS pulse_perp_positions_open ON pulse_perp_positions (user_id, opened_at DESC) WHERE closed_at IS NULL',
  );
  await pool.query(
    'CREATE INDEX IF NOT EXISTS pulse_perp_positions_side ON pulse_perp_positions (entity_id, side) WHERE closed_at IS NULL',
  );
  // Tables created before funding moved to an index still need the columns.
  await pool.query(
    'ALTER TABLE pulse_perp_markets ADD COLUMN IF NOT EXISTS funding_index numeric(24, 12) NOT NULL DEFAULT 0',
  );
  await pool.query(
    'ALTER TABLE pulse_perp_markets ADD COLUMN IF NOT EXISTS funding_at timestamptz NOT NULL DEFAULT now()',
  );
  await pool.query(
    'ALTER TABLE pulse_perp_positions ADD COLUMN IF NOT EXISTS funding_index numeric(24, 12) NOT NULL DEFAULT 0',
  );
  await pool.query(
    'ALTER TABLE pulse_perp_positions ADD COLUMN IF NOT EXISTS open_fee numeric(20, 6) NOT NULL DEFAULT 0',
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pulse_perp_fills (
      id bigserial PRIMARY KEY,
      position_id bigint NOT NULL,
      user_id text NOT NULL,
      entity_id text NOT NULL,
      kind text NOT NULL CHECK (kind IN ('open', 'close', 'liquidation')),
      side text NOT NULL,
      size numeric(20, 8) NOT NULL,
      price numeric(20, 8) NOT NULL,
      fee numeric(20, 6) NOT NULL,
      funding numeric(20, 6) NOT NULL DEFAULT 0,
      net numeric(20, 6) NOT NULL,
      at timestamptz NOT NULL DEFAULT now()
    )`);
  await pool.query(
    'CREATE INDEX IF NOT EXISTS pulse_perp_fills_by_user ON pulse_perp_fills (user_id, at DESC)',
  );
}

export class WalletStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalletStoreError';
  }
}

/**
 * Account id to wallet. One row per account, one key per row.
 *
 * The plaintext key exists only while a request is signing; it is sealed with
 * the master key before it reaches Postgres and opened per request.
 */
export class WalletStore {
  private readonly pool: Pool;
  private readonly masterKey: Buffer;

  constructor(pool: Pool, masterKey: Buffer) {
    this.pool = pool;
    this.masterKey = masterKey;
  }

  async get(accountId: string): Promise<StoredWallet | null> {
    const result = await this.pool.query<WalletRow>(
      `SELECT ${COLUMNS} FROM pulse_wallets WHERE user_id = $1`,
      [accountId],
    );
    const row = result.rows[0];
    return row === undefined ? null : this.toWallet(accountId, row);
  }

  /**
   * Returns the account's wallet, creating one on first use.
   *
   * Two requests can race here. The insert is the arbiter: the loser's row is
   * discarded and it reads back the winner's wallet, so an account can never
   * end up with two.
   */
  async provision(accountId: string): Promise<StoredWallet> {
    const existing = await this.get(accountId);
    if (existing !== null) return existing;
    const keypair = Keypair.generate();
    const sealed = seal(keypair.secretKey, this.masterKey, accountId);
    await this.pool.query(
      `INSERT INTO pulse_wallets
         (user_id, address, secret_ciphertext, secret_iv, secret_tag)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO NOTHING`,
      [accountId, keypair.publicKey.toBase58(), sealed.ciphertext, sealed.iv, sealed.tag],
    );
    const stored = await this.get(accountId);
    if (stored === null) {
      throw new WalletStoreError('wallet row was not readable after insert');
    }
    return stored;
  }

  /**
   * Takes the right to fund one account, so retries cannot double-send.
   *
   * A claim older than the window is treated as abandoned: the request that
   * took it died before it could finish, and the wallet still needs its demo
   * balance.
   */
  async claimFunding(accountId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE pulse_wallets
          SET funding_started_at = now()
        WHERE user_id = $1
          AND funded_at IS NULL
          AND (funding_started_at IS NULL
               OR funding_started_at < now() - make_interval(mins => $2::int))
        RETURNING user_id`,
      [accountId, FUNDING_CLAIM_MINUTES],
    );
    return (result.rowCount ?? 0) === 1;
  }

  /**
   * Stores one login challenge and drops the ones that can no longer be spent.
   *
   * The nonce is the only thing tying a signed message to a request this service
   * answered, so it is written before the page is told the message.
   */
  async rememberChallenge(nonce: string, expiresAt: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO pulse_login_nonces (nonce, expires_at)
       VALUES ($1, $2)
       ON CONFLICT (nonce) DO NOTHING`,
      [nonce, expiresAt],
    );
    await this.pool.query('DELETE FROM pulse_login_nonces WHERE expires_at < now()');
  }

  /** Removes a challenge, so the same signed message cannot sign in twice. */
  async spendChallenge(nonce: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM pulse_login_nonces
        WHERE nonce = $1 AND expires_at > now()
        RETURNING nonce`,
      [nonce],
    );
    return (result.rowCount ?? 0) === 1;
  }

  /**
   * Appends a filled trade to the public book.
   *
   * The chain already holds the money; this row is the only place the buyer and
   * the transaction signature survive, because a vault stores totals only. A
   * retried signature is ignored rather than failing an otherwise valid stake.
   */
  async recordStake(record: StakeRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO pulse_stakes
         (vault, address, role, side, amount_base, decimals, signature, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (signature) DO NOTHING`,
      [
        record.vault,
        record.address,
        record.role,
        record.side,
        record.amountBase.toString(),
        record.decimals,
        record.signature,
        record.note,
      ],
    );
  }

  /** Whether one transaction signature is already in the book. */
  async hasStake(signature: string): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT 1 FROM pulse_stakes WHERE signature = $1 LIMIT 1',
      [signature],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** The public book for one vault, newest first. */
  async publicStakes(vault: string, limit: number): Promise<readonly StakeView[]> {
    const result = await this.pool.query<StakeRow>(
      `SELECT vault, address, role, side, amount_base, decimals, signature, note, created_at
         FROM pulse_stakes
        WHERE vault = $1
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [vault, limit],
    );
    return result.rows.map((row) => this.toStake(row));
  }

  /** The agent's most recent counter-trades, across every pulse. */
  async agentStakes(limit: number): Promise<readonly StakeView[]> {
    const result = await this.pool.query<StakeRow>(
      `SELECT vault, address, role, side, amount_base, decimals, signature, note, created_at
         FROM pulse_stakes
        WHERE role = 'agent'
        ORDER BY created_at DESC, id DESC
        LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => this.toStake(row));
  }

  /** Records the claim's outcome and releases it for a later retry on failure. */
  async finishFunding(accountId: string, funded: boolean): Promise<void> {
    await this.pool.query(
      `UPDATE pulse_wallets
          SET funded_at = CASE WHEN $2 THEN now() ELSE funded_at END,
              funding_started_at = NULL
        WHERE user_id = $1`,
      [accountId, funded],
    );
  }

  private toStake(row: StakeRow): StakeView {
    return {
      vault: row.vault,
      address: row.address,
      role: row.role,
      side: row.side,
      amount: Number(row.amount_base) / 10 ** row.decimals,
      signature: row.signature,
      note: row.note,
      at: row.created_at.toISOString(),
    };
  }

  private toWallet(accountId: string, row: WalletRow): StoredWallet {
    const sealed: SealedSecret = {
      ciphertext: row.secret_ciphertext,
      iv: row.secret_iv,
      tag: row.secret_tag,
    };
    try {
      return {
        address: row.address,
        secretKey: open(sealed, this.masterKey, accountId),
        fundedAt: row.funded_at === null ? null : row.funded_at.toISOString(),
      };
    } catch (error) {
      if (error instanceof WalletKeyError) throw error;
      throw new WalletStoreError('stored key could not be read');
    }
  }
}
