/**
 * The pulse-vault adapter.
 *
 * The vault owns the USDC and the per-position receipts. This module only
 * moves instructions: it reads a margin ledger, prepares a deposit or withdraw
 * for the owner's wallet to sign, and sends the desk's lock and settle calls.
 * It never signs for a trader.
 */

import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import { createAssociatedTokenAccountInstruction, getAccount } from '@solana/spl-token';
import {
  decodeMargin,
  decodePositionLock,
  depositIx,
  lockIx,
  marginAddress,
  openMarginIx,
  ownerTokenAddress,
  positionAddress,
  settleIx,
  VAULT_PROGRAM_ID,
  vaultTokenAddress,
  withdrawIx,
} from '@pulse/vault-tx';
import type { WalletConfig } from './config.ts';

export interface VaultSettings {
  readonly programId: PublicKey;
  readonly authority: Keypair;
  readonly mint: PublicKey;
  readonly decimals: number;
  readonly connection: Connection;
}

export interface MarginRead {
  readonly free: number;
  readonly locked: number;
}

/** Whole collateral units, which is the unit the perp ledger uses. */
function units(base: bigint, decimals: number): number {
  return Number(base) / 10 ** decimals;
}

function base(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) throw new Error('amount must be positive');
  return BigInt(Math.round(amount * 10 ** decimals));
}

/**
 * A retried chain call is not an error when the first one landed. The receipt
 * is the idempotency key: the program refuses to lock or settle a key twice,
 * so those two refusals mean the requested outcome already holds.
 */
function alreadyDone(error: unknown, kind: 'lock' | 'settle'): boolean {
  const text = error instanceof Error ? error.message : String(error);
  if (kind === 'lock') return /already in use|0x0\b/.test(text);
  return /already settled|AlreadySettled|6013/.test(text);
}

export class SolanaVault {
  private readonly settings: VaultSettings;

  constructor(settings: VaultSettings) {
    this.settings = settings;
  }

  get programId(): PublicKey {
    return this.settings.programId;
  }

  get mint(): PublicKey {
    return this.settings.mint;
  }

  async margin(owner: PublicKey): Promise<MarginRead> {
    const account = await this.settings.connection.getAccountInfo(
      marginAddress(owner, this.settings.programId),
      'confirmed',
    );
    if (account === null) return { free: 0, locked: 0 };
    const decoded = decodeMargin(account.data);
    return {
      free: units(decoded.free, this.settings.decimals),
      locked: units(decoded.locked, this.settings.decimals),
    };
  }

  async free(owner: PublicKey): Promise<number> {
    return (await this.margin(owner)).free;
  }

  /**
   * The desk escrows a position's collateral.
   *
   * Returns the transaction signature, or an empty string when the receipt
   * already existed and this call sent nothing.
   */
  async lock(owner: PublicKey, key: number, amount: number): Promise<string> {
    const instruction = lockIx({
      authority: this.settings.authority.publicKey,
      owner,
      key: BigInt(key),
      amount: base(amount, this.settings.decimals),
      programId: this.settings.programId,
    });
    try {
      return await this.send([instruction], this.settings.authority);
    } catch (error) {
      if (!alreadyDone(error, 'lock')) throw error;
      return '';
    }
  }

  /**
   * Closes a position at its signed net result.
   *
   * Returns the result the receipt holds, not the result this call computed.
   * A retry after a crash therefore replays the first settlement exactly rather
   * than pricing the close at a later tick.
   */
  async settle(owner: PublicKey, key: number, pnl: number): Promise<number> {
    const instruction = settleIx({
      authority: this.settings.authority.publicKey,
      owner,
      key: BigInt(key),
      pnl: BigInt(Math.round(pnl * 10 ** this.settings.decimals)),
      mint: this.settings.mint,
      programId: this.settings.programId,
    });
    try {
      await this.send([instruction], this.settings.authority);
    } catch (error) {
      if (!alreadyDone(error, 'settle')) throw error;
    }
    const receipt = await this.settings.connection.getAccountInfo(
      positionAddress(owner, BigInt(key), this.settings.programId),
      'confirmed',
    );
    if (receipt === null) throw new Error('the position receipt disappeared');
    return units(decodePositionLock(receipt.data).pnl, this.settings.decimals);
  }

  /**
   * Builds the owner's deposit without signing. The dashboard's wallet signs
   * it, so the service never holds the key that funds margin.
   */
  async prepareDeposit(owner: PublicKey, amount: number): Promise<{ transaction: string }> {
    const instructions: TransactionInstruction[] = [];
    if (!(await this.marginExists(owner))) {
      instructions.push(openMarginIx(owner, this.settings.programId));
    }
    if (!(await this.ownerTokenExists(owner))) {
      instructions.push(
        createAssociatedTokenAccountInstruction(
          owner,
          ownerTokenAddress(owner, this.settings.mint),
          owner,
          this.settings.mint,
        ),
      );
    }
    instructions.push(
      depositIx({
        owner,
        mint: this.settings.mint,
        amount: base(amount, this.settings.decimals),
        programId: this.settings.programId,
      }),
    );
    return this.prepare(instructions, owner);
  }

  async prepareWithdraw(owner: PublicKey, amount: number): Promise<{ transaction: string }> {
    if (!(await this.marginExists(owner))) throw new Error('there is no margin account');
    return this.prepare(
      [
        withdrawIx({
          owner,
          mint: this.settings.mint,
          amount: base(amount, this.settings.decimals),
          programId: this.settings.programId,
        }),
      ],
      owner,
    );
  }

  /** Builds an unsigned transaction for the owner's wallet. */
  private async prepare(
    instructions: readonly TransactionInstruction[],
    feePayer: PublicKey,
  ): Promise<{ transaction: string }> {
    const transaction = new Transaction().add(...instructions);
    transaction.feePayer = feePayer;
    const latest = await this.settings.connection.getLatestBlockhash('confirmed');
    transaction.recentBlockhash = latest.blockhash;
    return {
      transaction: transaction
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString('base64'),
    };
  }

  private async send(
    instructions: readonly TransactionInstruction[],
    signer: Keypair,
  ): Promise<string> {
    const transaction = new Transaction().add(...instructions);
    transaction.feePayer = signer.publicKey;
    const latest = await this.settings.connection.getLatestBlockhash('confirmed');
    transaction.recentBlockhash = latest.blockhash;
    transaction.sign(signer);
    const signature = await this.settings.connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });
    const confirmation = await this.settings.connection.confirmTransaction(
      {
        signature,
        blockhash: latest.blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight,
      },
      'confirmed',
    );
    if (confirmation.value.err !== null) {
      throw new Error(`the vault transaction failed: ${JSON.stringify(confirmation.value.err)}`);
    }
    return signature;
  }

  private async marginExists(owner: PublicKey): Promise<boolean> {
    const info = await this.settings.connection.getAccountInfo(
      marginAddress(owner, this.settings.programId),
      'confirmed',
    );
    return info !== null;
  }

  private async ownerTokenExists(owner: PublicKey): Promise<boolean> {
    try {
      await getAccount(
        this.settings.connection,
        ownerTokenAddress(owner, this.settings.mint),
        'confirmed',
      );
      return true;
    } catch {
      return false;
    }
  }

  /** The vault token account is read for diagnostics and the ops script. */
  async vaultToken(): Promise<PublicKey> {
    return vaultTokenAddress(this.settings.mint, this.settings.programId);
  }
}

function secretKey(raw: string): Keypair {
  const bytes = Buffer.from(raw.trim(), 'base64');
  if (bytes.length !== 64) throw new Error('PULSE_VAULT_AUTHORITY_KEY must be 64 bytes of base64');
  return Keypair.fromSecretKey(new Uint8Array(bytes));
}

/**
 * The vault is off unless a desk key is configured. There is no demo fallback:
 * with no key, the perp desk refuses to start and the HTTP surface answers 503.
 */
export function vaultSettingsFromEnv(
  env: NodeJS.ProcessEnv,
  config: WalletConfig,
): VaultSettings | null {
  const raw = env.PULSE_VAULT_AUTHORITY_KEY?.trim();
  if (raw === undefined || raw === '') return null;
  const programId = new PublicKey(env.PULSE_VAULT_PROGRAM?.trim() || VAULT_PROGRAM_ID);
  if (programId.toBase58() !== VAULT_PROGRAM_ID) {
    throw new Error(`PULSE_VAULT_PROGRAM must be ${VAULT_PROGRAM_ID}`);
  }
  return {
    programId,
    authority: secretKey(raw),
    mint: config.collateralMint,
    decimals: config.collateralDecimals,
    connection: new Connection(config.rpcUrl, 'confirmed'),
  };
}
