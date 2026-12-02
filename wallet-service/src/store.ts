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
