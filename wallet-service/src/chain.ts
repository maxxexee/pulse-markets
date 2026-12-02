import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAccount,
} from '@solana/spl-token';
import {
  betCommitIx,
  betVaultPda,
  createBetVaultIx,
  decodeBetVault,
  launchBetVaultIx,
  marketPda,
  randomId,
  userCollateralAta,
  type Side,
  type VaultRead,
} from '@pulse/pm-amm-tx';
import type { WalletConfig } from './config.ts';

export type ChainFailureKind = 'chain-input' | 'chain-send';

export class ChainActionError extends Error {
  readonly kind: ChainFailureKind;

  constructor(kind: ChainFailureKind, message: string) {
    super(message);
    this.name = 'ChainActionError';
    this.kind = kind;
  }
}

export interface FundingState {
  readonly sol: boolean;
  readonly tokens: boolean;
}

export interface PulseInput {
  readonly name: string;
  readonly commitSecs: number;
  readonly marketSecs: number;
  readonly minTotal: number;
  readonly lpBps: number;
}

export interface OpenedPulse {
  readonly vault: PublicKey;
  readonly vaultId: bigint;
  readonly signature: string;
}

export interface LaunchedPulse {
  readonly market: PublicKey;
  readonly signature: string;
}

/** The chain calls the handler is allowed to make, injectable for tests. */
export interface Chain {
  fund(address: PublicKey): Promise<FundingState>;
  balances(address: PublicKey): Promise<{ sol: number; collateral: number }>;
  readVault(address: PublicKey): Promise<VaultRead | null>;
  create(wallet: Keypair, input: PulseInput): Promise<OpenedPulse>;
  stake(wallet: Keypair, vault: PublicKey, side: Side, amountBaseUnits: bigint): Promise<string>;
  launch(wallet: Keypair, vault: PublicKey): Promise<LaunchedPulse>;
}

/** Reads a program's own error line out of a failed send, if it wrote one. */
async function failureDetail(
  connection: Connection,
  error: unknown,
  action: string,
): Promise<string> {
  if (error instanceof SendTransactionError) {
    try {
      const logs = await error.getLogs(connection);
      const program = logs?.find((line) => line.includes('Error Message') || line.includes('Error Code'));
      if (program !== undefined) return `${action} failed: ${program.trim()}`;
    } catch {
      // The simulation logs are diagnostics; the send error below still stands.
    }
  }
  const detail = error instanceof Error ? error.message : String(error);
  return `${action} failed: ${detail}`;
}

/**
 * Signing and sending for a custodial wallet.
 *
 * Every method takes the wallet it acts for and signs only the instruction it
 * built here. Nothing accepts a caller-supplied transaction.
 */
export class SolanaChain implements Chain {
  private readonly connection: Connection;
  private readonly config: WalletConfig;
  private readonly sponsor: Keypair;

  constructor(config: WalletConfig, sponsor: Keypair) {
    this.config = config;
    this.sponsor = sponsor;
    this.connection = new Connection(config.rpcUrl, 'confirmed');
  }

  async balances(address: PublicKey): Promise<{ sol: number; collateral: number }> {
    const [lamports, tokens] = await Promise.all([
      this.connection.getBalance(address),
      this.tokenBalance(userCollateralAta(this.config.collateralMint, address)),
    ]);
    return {
      sol: lamports / 1_000_000_000,
      collateral: Number(tokens) / 10 ** this.config.collateralDecimals,
    };
  }

  async readVault(address: PublicKey): Promise<VaultRead | null> {
    const account = await this.connection.getAccountInfo(address);
    return account === null ? null : decodeBetVault(address.toBase58(), account.data);
  }

  /**
   * Tops a new wallet up to the demo balances.
   *
   * Safe to call again: it only moves the shortfall, so a retry after a partial
   * run cannot send the demo amount twice.
   */
  async fund(address: PublicKey): Promise<FundingState> {
    const instructions: TransactionInstruction[] = [];
    const solShortfall = this.config.demoLamports - BigInt(await this.connection.getBalance(address));
    if (solShortfall > 0n) {
      instructions.push(
        SystemProgram.transfer({
          fromPubkey: this.sponsor.publicKey,
          toPubkey: address,
          lamports: solShortfall,
        }),
      );
    }

    const userAta = userCollateralAta(this.config.collateralMint, address);
    const sponsorAta = userCollateralAta(this.config.collateralMint, this.sponsor.publicKey);
    const held = await this.tokenBalance(userAta);
    const tokenShortfall = this.config.demoTokenBaseUnits - held;
    const sponsorHolds = await this.tokenBalance(sponsorAta);
    if (tokenShortfall > 0n && sponsorHolds >= tokenShortfall) {
      const account = await this.connection.getAccountInfo(userAta);
      if (account === null) {
        instructions.push(
          createAssociatedTokenAccountInstruction(
            this.sponsor.publicKey,
            userAta,
            address,
            this.config.collateralMint,
          ),
        );
      }
      instructions.push(
        createTransferInstruction(sponsorAta, userAta, this.sponsor.publicKey, tokenShortfall),
      );
    }

    if (instructions.length > 0) {
      await this.send(this.sponsor, instructions);
    }
    const sol = BigInt(await this.connection.getBalance(address)) >= this.config.demoLamports;
    const tokens = (await this.tokenBalance(userAta)) >= this.config.demoTokenBaseUnits;
    return { sol, tokens };
  }

  async create(wallet: Keypair, input: PulseInput): Promise<OpenedPulse> {
    const { instruction, vault, vaultId } = createBetVaultIx(
      wallet.publicKey,
      { ...input, resolver: this.config.resolver.toBase58() },
      this.config.collateralMint,
      this.config.programId,
    );
    return { vault, vaultId, signature: await this.send(wallet, [instruction]) };
  }

  async stake(
    wallet: Keypair,
    vault: PublicKey,
    side: Side,
    amountBaseUnits: bigint,
  ): Promise<string> {
    const instruction = betCommitIx(
      wallet.publicKey,
      vault,
      side,
      amountBaseUnits,
      this.config.collateralMint,
      this.config.programId,
    );
    return this.send(wallet, [instruction]);
  }

  async launch(wallet: Keypair, vault: PublicKey): Promise<LaunchedPulse> {
    // The market id is independent of the vault id: launch opens a new market
    // and the vault records its address. The SDK picks a random u48 the same way.
    const marketId = randomId();
    const instruction = launchBetVaultIx(
      wallet.publicKey,
      vault,
      marketId,
      this.config.collateralMint,
      this.config.programId,
    );
    return {
      market: marketPda(marketId, this.config.programId),
      signature: await this.send(wallet, [instruction]),
    };
  }

  /** One signed transaction, built here, costing the wallet its own fee. */
  private async send(wallet: Keypair, instructions: TransactionInstruction[]): Promise<string> {
    const transaction = new Transaction();
    // 1.4M is the budget the SDK sets for these instructions; the 200k default
    // runs out while launch builds the market, its mints and both metadata.
    transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
    transaction.add(...instructions);
    transaction.feePayer = wallet.publicKey;
    try {
      return await sendAndConfirmTransaction(this.connection, transaction, [wallet], {
        commitment: 'confirmed',
        maxRetries: 3,
      });
    } catch (error) {
      throw new ChainActionError(
        'chain-send',
        await failureDetail(this.connection, error, 'transaction'),
      );
    }
  }

  private async tokenBalance(account: PublicKey): Promise<bigint> {
    try {
      const token = await getAccount(this.connection, account, 'confirmed');
      return token.amount;
    } catch {
      return 0n;
    }
  }
}

