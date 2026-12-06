import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type SignatureStatus,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAccount,
} from '@solana/spl-token';
import * as anchor from '@anchor-lang/core';
import { PmAmmClient } from '@pm-amm/sdk';
import {
  betCommitIx,
  betVaultPda,
  createBetVaultIx,
  decodeBetVault,
  decodeMarket,
  launchBetVaultIx,
  marketPda,
  PROTOCOL_DAO,
  randomId,
  swapIx,
  userCollateralAta,
  type MarketRead,
  type Side,
  type SwapDirection,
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

/** An unsigned transaction, base64-encoded for the browser wallet. */
export interface PreparedTransaction {
  readonly transaction: string;
}

export interface PreparedPulse extends PreparedTransaction {
  readonly vault: string;
  readonly vaultId: string;
}

export interface PreparedLaunch extends PreparedTransaction {
  readonly market: string;
}

/** The chain calls the handler is allowed to make, injectable for tests. */
export interface Chain {
  fund(address: PublicKey): Promise<FundingState>;
  balances(address: PublicKey): Promise<{ sol: number; collateral: number }>;
  collateral(owner: PublicKey): Promise<bigint>;
  withdraw(wallet: Keypair, destination: PublicKey, amountBaseUnits: bigint): Promise<string>;
  readVault(address: PublicKey): Promise<VaultRead | null>;
  create(wallet: Keypair, input: PulseInput): Promise<OpenedPulse>;
  stake(wallet: Keypair, vault: PublicKey, side: Side, amountBaseUnits: bigint): Promise<string>;
  launch(wallet: Keypair, vault: PublicKey): Promise<LaunchedPulse>;
  readMarket(address: PublicKey): Promise<MarketRead | null>;
  tokenBalances(owner: PublicKey, market: PublicKey): Promise<{ yes: number; no: number }>;
  swap(
    wallet: Keypair,
    market: PublicKey,
    direction: SwapDirection,
    amountBaseUnits: bigint,
    minOutputBaseUnits: bigint,
  ): Promise<string>;
  claim(wallet: Keypair, vault: PublicKey): Promise<string>;
  redeem(wallet: Keypair, market: PublicKey): Promise<string>;
  prepareCreate?(owner: PublicKey, input: PulseInput): Promise<PreparedPulse>;
  prepareStake?(
    owner: PublicKey,
    vault: PublicKey,
    side: Side,
    amountBaseUnits: bigint,
  ): Promise<PreparedTransaction>;
  prepareLaunch?(owner: PublicKey, vault: PublicKey): Promise<PreparedLaunch>;
  prepareSwap?(
    owner: PublicKey,
    market: PublicKey,
    direction: SwapDirection,
    amountBaseUnits: bigint,
    minOutputBaseUnits: bigint,
  ): Promise<PreparedTransaction>;
  prepareClaim?(owner: PublicKey, vault: PublicKey): Promise<PreparedTransaction>;
  prepareRedeem?(owner: PublicKey, market: PublicKey): Promise<PreparedTransaction>;
  confirmSignature?(signature: string): Promise<boolean>;
}

/**
 * What the page says when a send does not land. The service keeps the raw
 * logs in its own log, because a Solana confirmation error is unreadable to
 * the person who clicked.
 */
const DROPPED = 'devnet dropped this before it landed; nothing changed, so try again';
const UNCHECKED =
  'devnet did not confirm this in time and the result could not be checked; look at your activity before trying again';
const REFUSED = 'the pulse program refused this; nothing changed';
const REJECTED = 'this was rejected before it was sent; nothing changed';
const UNREACHABLE = 'devnet could not be reached; nothing changed, so try again';

/** Turns a refused send into one sentence, keeping the logs for the operator. */
async function sendFailure(connection: Connection, error: unknown): Promise<string> {
  if (error instanceof SendTransactionError) {
    try {
      const logs = await error.getLogs(connection);
      const program = logs?.find((line) => line.includes('Error Message'));
      if (program !== undefined) {
        console.error('transaction refused by the program', program.trim());
        return REFUSED;
      }
    } catch {
      // The simulation logs are diagnostics; the sentence below still stands.
    }
    return REJECTED;
  }
  console.error('sending failed', error instanceof Error ? error.message : error);
  return UNREACHABLE;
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

  constructor(config: WalletConfig, sponsor: Keypair, connection?: Connection) {
    this.config = config;
    this.sponsor = sponsor;
    this.connection = connection ?? new Connection(config.rpcUrl, 'confirmed');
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

  /** The wallet's free collateral, in base units, read without float division. */
  async collateral(owner: PublicKey): Promise<bigint> {
    return this.tokenBalance(userCollateralAta(this.config.collateralMint, owner));
  }

  /**
   * Sends the wallet's free USDC to another address.
   *
   * The destination's token account is created when it is missing, with the
   * sender paying its rent, the same way a stake creates the accounts it needs.
   * Only the wallet's own key signs, so the transfer cannot exceed its balance.
   */
  async withdraw(
    wallet: Keypair,
    destination: PublicKey,
    amountBaseUnits: bigint,
  ): Promise<string> {
    const source = userCollateralAta(this.config.collateralMint, wallet.publicKey);
    const target = userCollateralAta(this.config.collateralMint, destination);
    const instructions: TransactionInstruction[] = [];
    if ((await this.connection.getAccountInfo(target)) === null) {
      instructions.push(
        createAssociatedTokenAccountInstruction(
          wallet.publicKey,
          target,
          destination,
          this.config.collateralMint,
        ),
      );
    }
    instructions.push(
      createTransferInstruction(source, target, wallet.publicKey, amountBaseUnits),
    );
    return this.send(wallet, instructions);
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

  private createParts(
    owner: PublicKey,
    input: PulseInput,
  ): { instruction: TransactionInstruction; vault: PublicKey; vaultId: bigint } {
    return createBetVaultIx(
      owner,
      { ...input, resolver: this.config.resolver.toBase58() },
      this.config.collateralMint,
      this.config.programId,
    );
  }

  async create(wallet: Keypair, input: PulseInput): Promise<OpenedPulse> {
    const { instruction, vault, vaultId } = this.createParts(wallet.publicKey, input);
    return { vault, vaultId, signature: await this.send(wallet, [instruction]) };
  }

  async prepareCreate(owner: PublicKey, input: PulseInput): Promise<PreparedPulse> {
    const { instruction, vault, vaultId } = this.createParts(owner, input);
    return {
      transaction: await this.prepared(owner, [instruction]),
      vault: vault.toBase58(),
      vaultId: vaultId.toString(),
    };
  }

  private stakeInstruction(
    owner: PublicKey,
    vault: PublicKey,
    side: Side,
    amountBaseUnits: bigint,
  ): TransactionInstruction {
    return betCommitIx(
      owner,
      vault,
      side,
      amountBaseUnits,
      this.config.collateralMint,
      this.config.programId,
    );
  }

  async stake(
    wallet: Keypair,
    vault: PublicKey,
    side: Side,
    amountBaseUnits: bigint,
  ): Promise<string> {
    return this.send(wallet, [this.stakeInstruction(wallet.publicKey, vault, side, amountBaseUnits)]);
  }

  async prepareStake(
    owner: PublicKey,
    vault: PublicKey,
    side: Side,
    amountBaseUnits: bigint,
  ): Promise<PreparedTransaction> {
    return {
      transaction: await this.prepared(owner, [
        this.stakeInstruction(owner, vault, side, amountBaseUnits),
      ]),
    };
  }

  private launchParts(
    owner: PublicKey,
    vault: PublicKey,
  ): { instruction: TransactionInstruction; market: PublicKey } {
    // The market id is independent of the vault id: launch opens a new market
    // and the vault records its address. The SDK picks a random u48 the same way.
    const marketId = randomId();
    return {
      market: marketPda(marketId, this.config.programId),
      instruction: launchBetVaultIx(
        owner,
        vault,
        marketId,
        this.config.collateralMint,
        this.config.programId,
      ),
    };
  }

  async launch(wallet: Keypair, vault: PublicKey): Promise<LaunchedPulse> {
    const { instruction, market } = this.launchParts(wallet.publicKey, vault);
    return { market, signature: await this.send(wallet, [instruction]) };
  }

  async prepareLaunch(owner: PublicKey, vault: PublicKey): Promise<PreparedLaunch> {
    const { instruction, market } = this.launchParts(owner, vault);
    return { transaction: await this.prepared(owner, [instruction]), market: market.toBase58() };
  }

  async readMarket(address: PublicKey): Promise<MarketRead | null> {
    const account = await this.connection.getAccountInfo(address);
    return account === null ? null : decodeMarket(address.toBase58(), account.data);
  }

  /** The wallet's YES and NO tokens for one market, if their accounts exist. */
  async tokenBalances(owner: PublicKey, market: PublicKey): Promise<{ yes: number; no: number }> {
    const read = await this.readMarket(market);
    if (read === null) throw new ChainActionError('chain-input', 'market not found');
    const scale = 10 ** this.config.collateralDecimals;
    const [yes, no] = await Promise.all([
      this.tokenBalance(userCollateralAta(new PublicKey(read.yesMint), owner)),
      this.tokenBalance(userCollateralAta(new PublicKey(read.noMint), owner)),
    ]);
    return { yes: Number(yes) / scale, no: Number(no) / scale };
  }

  /**
   * Buys or sells YES or NO on a live market, from the wallet's own tokens.
   *
   * The swap instruction names all three of the wallet's token accounts, so the
   * missing ones are created first and the wallet pays their rent. The market
   * creator's fee account is created the same way, which is what the SDK does.
   */
  private async swapInstructions(
    owner: PublicKey,
    market: PublicKey,
    direction: SwapDirection,
    amountBaseUnits: bigint,
    minOutputBaseUnits: bigint,
  ): Promise<TransactionInstruction[]> {
    const read = await this.readMarket(market);
    if (read === null) throw new ChainActionError('chain-input', 'market not found');
    const mint = new PublicKey(read.collateralMint);
    const yesMint = new PublicKey(read.yesMint);
    const noMint = new PublicKey(read.noMint);
    const creator = new PublicKey(read.authority);
    const accounts = [
      { mint, owner },
      { mint: yesMint, owner },
      { mint: noMint, owner },
      { mint, owner: creator },
      { mint, owner: new PublicKey(PROTOCOL_DAO) },
    ];
    const instructions: TransactionInstruction[] = [];
    for (const entry of accounts) {
      const ata = userCollateralAta(entry.mint, entry.owner);
      if ((await this.connection.getAccountInfo(ata)) !== null) continue;
      instructions.push(
        createAssociatedTokenAccountInstruction(owner, ata, entry.owner, entry.mint),
      );
    }
    instructions.push(
      swapIx(owner, {
        market,
        direction,
        amountIn: amountBaseUnits,
        minOutput: minOutputBaseUnits,
        collateralMint: mint,
        creatorAuthority: creator,
        programId: this.config.programId,
      }),
    );
    return instructions;
  }

  async swap(
    wallet: Keypair,
    market: PublicKey,
    direction: SwapDirection,
    amountBaseUnits: bigint,
    minOutputBaseUnits: bigint,
  ): Promise<string> {
    return this.send(
      wallet,
      await this.swapInstructions(
        wallet.publicKey,
        market,
        direction,
        amountBaseUnits,
        minOutputBaseUnits,
      ),
    );
  }

  async prepareSwap(
    owner: PublicKey,
    market: PublicKey,
    direction: SwapDirection,
    amountBaseUnits: bigint,
    minOutputBaseUnits: bigint,
  ): Promise<PreparedTransaction> {
    return {
      transaction: await this.prepared(
        owner,
        await this.swapInstructions(
          owner,
          market,
          direction,
          amountBaseUnits,
          minOutputBaseUnits,
        ),
      ),
    };
  }

  /**
   * Pays the wallet's own position in a settled vault.
   *
   * Settlement freezes the pot and each position is paid its share; only the
   * position owner can claim, so this is signed with the account's key rather
   * than the resolver's. The program is the judge of whether the position won.
   */
  async claim(wallet: Keypair, vault: PublicKey): Promise<string> {
    return String(await this.client(wallet).send.claimBet(vault));
  }

  /**
   * Burns the wallet's YES and NO tokens on a resolved market.
   *
   * The program pays one USDC per winning token and burns the losing
   * side in the same instruction, so nothing is left behind. Only the holder
   * can redeem, which is why this is signed with the account's key.
   */
  async redeem(wallet: Keypair, market: PublicKey): Promise<string> {
    return String(await this.client(wallet).send.claimWinnings(market));
  }

  /** The claim instruction for a wallet that signs in the browser. */
  async prepareClaim(owner: PublicKey, vault: PublicKey): Promise<PreparedTransaction> {
    const instruction = await this.readClient().ix.claimBet({ signer: owner, betVault: vault });
    return { transaction: await this.prepared(owner, [instruction]) };
  }

  /** The redemption instruction for a wallet that signs in the browser. */
  async prepareRedeem(owner: PublicKey, market: PublicKey): Promise<PreparedTransaction> {
    const instruction = await this.readClient().ix.claimWinnings({ signer: owner, market });
    return { transaction: await this.prepared(owner, [instruction]) };
  }

  /** Whether devnet confirmed a signature the browser sent, and it succeeded. */
  async confirmSignature(signature: string): Promise<boolean> {
    const status = await this.signatureStatus(signature);
    return status !== null && status !== undefined && status.err === null;
  }

  /** A read-only pm-AMM client, for instruction builders that do not sign. */
  private readClient(): PmAmmClient {
    return PmAmmClient.readOnly(
      this.connection,
      this.config.programId,
      this.config.collateralMint,
    );
  }

  /** The pm-AMM client bound to one account's key. */
  private client(wallet: Keypair): PmAmmClient {
    const provider = new anchor.AnchorProvider(this.connection, new anchor.Wallet(wallet), {
      commitment: 'confirmed',
    });
    return PmAmmClient.fromProvider(provider, this.config.programId, this.config.collateralMint);
  }

  /**
   * One signed transaction, built here, costing the wallet its own fee.
   *
   * The blockhash is the deadline as well as the replay guard: once it
   * expires the transaction can never land, so the wait ends there instead of
   * retrying against a dead hash. An expiry is not a verdict, though, because
   * the send can have landed while the confirmation was still waiting; the
   * signature status is what decides.
   */
  /**
   * One unsigned transaction, base64-encoded for a browser wallet to sign.
   *
   * The fee payer is the wallet that will sign. The blockhash is fresh, so the
   * browser has the usual window to sign and send; nothing here can move funds
   * without that wallet's signature.
   */
  private async prepared(
    owner: PublicKey,
    instructions: TransactionInstruction[],
  ): Promise<string> {
    const transaction = new Transaction();
    transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
    transaction.add(...instructions);
    transaction.feePayer = owner;
    const { blockhash } = await this.connection.getLatestBlockhash('confirmed');
    transaction.recentBlockhash = blockhash;
    return transaction
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString('base64');
  }

  private async send(wallet: Keypair, instructions: TransactionInstruction[]): Promise<string> {
    const transaction = new Transaction();
    // 1.4M is the budget the SDK sets for these instructions; the 200k default
    // runs out while launch builds the market, its mints and both metadata.
    transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
    transaction.add(...instructions);
    transaction.feePayer = wallet.publicKey;
    const { blockhash, lastValidBlockHeight } =
      await this.connection.getLatestBlockhash('confirmed');
    transaction.recentBlockhash = blockhash;
    transaction.sign(wallet);

    let signature: string;
    try {
      signature = await this.connection.sendRawTransaction(transaction.serialize(), {
        maxRetries: 3,
      });
    } catch (error) {
      throw new ChainActionError('chain-send', await sendFailure(this.connection, error));
    }

    try {
      const confirmation = await this.connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        'confirmed',
      );
      if (confirmation.value.err === null) return signature;
    } catch {
      // The wait ending is not the outcome; the status below is.
    }
    const status = await this.signatureStatus(signature);
    if (status === undefined) throw new ChainActionError('chain-send', UNCHECKED);
    if (status === null) throw new ChainActionError('chain-send', DROPPED);
    if (status.err !== null) throw new ChainActionError('chain-send', REFUSED);
    return signature;
  }

  /** The chain's own verdict, or undefined when the read itself failed. */
  private async signatureStatus(signature: string): Promise<SignatureStatus | null | undefined> {
    try {
      const response = await this.connection.getSignatureStatus(signature, {
        searchTransactionHistory: true,
      });
      return response.value;
    } catch {
      return undefined;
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

