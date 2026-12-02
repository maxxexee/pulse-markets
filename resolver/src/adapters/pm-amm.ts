import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { MarketSpec } from '../domain/market.ts';
import type { TrendMarketSpec } from '../domain/trend-market.ts';

/** Terms pm-AMM needs to name a market, whichever rule settles it. */
type ChainMarketSpec = MarketSpec | TrendMarketSpec;
import type { ResolutionOutcome } from '../domain/resolution.ts';

const require = createRequire(import.meta.url);

/** Both clusters deploy the same program; only the collateral mint differs. */
const DEFAULT_PROGRAM_ID = 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y';
const DEFAULT_DEVNET_USDC = '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ';
const DEFAULT_RPC_URL = 'https://api.devnet.solana.com';
/**
 * Shortest market the deployed pm-AMM program accepts.
 *
 * The SDK documents five minutes, but the devnet program rejects a 300 second
 * market with InvalidDuration (6012) and accepts 3600, so the floor enforced
 * here is the one the chain actually applies. A shorter market is refused before
 * it costs a simulation round trip.
 */
const MIN_DURATION_SECS = 3600;
/**
 * Bet vault window bounds as the deployed program enforces them.
 *
 * `initialize_bet_vault` accepts a stake window of a minute to seven days and a
 * market of five minutes to thirty (6034 InvalidCommitDuration, 6035
 * InvalidMarketDuration), but `launch_bet_vault` then rejects any market under an
 * hour with InvalidDuration (6012). The market bound here is the launch one,
 * because a vault that cannot launch locks every stake until the void grace.
 */
const MIN_COMMIT_SECS = 60;
const MAX_COMMIT_SECS = 7 * 86_400;
const MIN_VAULT_MARKET_SECS = 3600;
const MAX_NAME_BYTES = 64;

export type ChainErrorKind = 'chain-config' | 'chain-input' | 'chain-send';

export class ChainError extends Error {
  readonly kind: ChainErrorKind;

  constructor(kind: ChainErrorKind, message: string) {
    super(message);
    this.name = 'ChainError';
    this.kind = kind;
  }
}

export interface ChainConfig {
  readonly rpcUrl: string;
  readonly keypairPath: string;
  readonly programId: string;
  readonly collateralMint: string;
}

/** Reads chain settings from the environment, which is where a key path belongs. */
export function chainConfigFromEnv(env: NodeJS.ProcessEnv): ChainConfig {
  const keypairPath = env.PULSE_KEYPAIR;
  if (keypairPath === undefined || keypairPath.length === 0) {
    throw new ChainError('chain-config', 'PULSE_KEYPAIR must name a keypair file');
  }
  return {
    rpcUrl: env.PULSE_RPC_URL ?? DEFAULT_RPC_URL,
    keypairPath,
    programId: env.PULSE_PM_AMM_PROGRAM ?? DEFAULT_PROGRAM_ID,
    collateralMint: env.PULSE_USDC_MINT ?? DEFAULT_DEVNET_USDC,
  };
}

/** The market question, cut on a byte boundary so the name stays valid UTF-8. */
export function marketName(spec: ChainMarketSpec): string {
  const side = spec.comparison === 'below' ? 'below' : 'above';
  const subject = 'kind' in spec ? 'trend momentum' : 'attention close';
  const name = `PULSE ${subject} ${side} ${spec.threshold} on ${spec.epochDay}?`;
  const bytes = Buffer.from(name, 'utf8');
  if (bytes.length <= MAX_NAME_BYTES) {
    return name;
  }
  return bytes.subarray(0, MAX_NAME_BYTES).toString('utf8').replace(/\uFFFD$/u, '').trimEnd();
}

/** Epoch end as a unix timestamp, the value pm-AMM closes the market on. */
export function epochEndTs(epochDay: string): number {
  return Math.floor(Date.parse(`${epochDay}T00:00:00Z`) / 1000);
}

export interface CreateOnChainOptions {
  /** Seconds the market trades before expiry; at least 3600. */
  readonly durationSecs: number;
  /** Starting YES price in basis points of probability, 100 to 9900. */
  readonly initialPriceBps: number;
  /** Collateral seeded as liquidity, in whole USDC; zero opens an empty book. */
  readonly depositUsdc: number;
}

export interface OnChainMarket {
  readonly marketId: number;
  readonly marketPda: string;
  readonly signature: string;
}

/** A bet vault before it has a market: stakes only, no trading yet. */
export interface OnChainVault {
  readonly vaultId: number;
  readonly betVaultPda: string;
  readonly signature: string;
}

/** A bet vault's market, opened at the odds the stakes implied. */
export interface OnChainLaunchedVault {
  readonly marketId: number;
  readonly marketPda: string;
  readonly signature: string;
}

export interface VaultCreateOptions {
  readonly name: string;
  /** Seconds stakes are accepted for. */
  readonly commitDurationSecs: number;
  /** Seconds the market trades after launch. */
  readonly marketDurationSecs: number;
  /** Stakes below this leave the vault unlaunched, in whole collateral units. */
  readonly minTotalUsdc: number;
  /** Share of the pot seeded as liquidity at launch, in basis points. */
  readonly lpBps: number;
  /** Only key allowed to resolve; omitted means the creating wallet resolves. */
  readonly resolver?: string;
}


interface PmAmmSend {
  createMarket(input: {
    name: string;
    durationSecs: number;
    initialPriceBps: number;
    depositUsdc: number;
  }): Promise<OnChainMarket>;
  resolveMarket(market: unknown, side: ResolutionOutcome): Promise<string>;
  createBetVault(input: {
    name: string;
    commitDurationSecs: number;
    marketDurationSecs: number;
    minTotal: number;
    lpBps?: number;
    resolver?: unknown;
  }): Promise<OnChainVault>;
  betCommit(betVault: unknown, side: ResolutionOutcome, amount: number): Promise<string>;
  launchBetVault(betVault: unknown): Promise<OnChainLaunchedVault>;
  resolveBetVault(betVault: unknown, side: ResolutionOutcome): Promise<string>;
  settleBetVault(betVault: unknown): Promise<string>;
  claimBet(betVault: unknown): Promise<string>;
}

export interface PmAmmClientLike {
  readonly send: PmAmmSend;
  fetchBetVault(pda: unknown): Promise<BetVaultLike | null>;
}

/** The vault fields the site reads, as the program returns them. */
export interface BetVaultLike {
  readonly authority: { toBase58(): string };
  readonly collateralMint: { toBase58(): string };
  readonly name: readonly number[];
  readonly commitEndTs: { toString(): string };
  readonly marketEndTs: { toString(): string };
  readonly yesTotal: { toString(): string };
  readonly noTotal: { toString(): string };
  readonly minTotal: { toString(): string };
  readonly commitCount: number;
  readonly launched: boolean;
  readonly priceBps: number;
  readonly market: { toBase58(): string };
  readonly winningSide: number;
  readonly settled: boolean;
  readonly payoutPool: { toString(): string };
  readonly paidOut: { toString(): string };
  readonly refunding: boolean;
  readonly voided: boolean;
}

interface PmAmmSdk {
  PmAmmClient: {
    fromProvider(provider: unknown, programId: unknown, collateralMint: unknown): PmAmmClientLike;
  };
}

interface AnchorCore {
  AnchorProvider: new (connection: unknown, wallet: unknown, opts: unknown) => unknown;
  Wallet: new (keypair: unknown) => unknown;
}

interface Web3 {
  Connection: new (endpoint: string, commitment?: string) => unknown;
  Keypair: { fromSecretKey(secret: Uint8Array): unknown };
  PublicKey: new (value: string) => unknown;
}

export async function loadClient(config: ChainConfig): Promise<PmAmmClientLike> {
  const sdk = require('@pm-amm/sdk') as PmAmmSdk;
  const anchor = require('@anchor-lang/core') as AnchorCore;
  const web3 = require('@solana/web3.js') as Web3;

  let secret: number[];
  try {
    secret = JSON.parse(await readFile(config.keypairPath, 'utf8')) as number[];
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ChainError('chain-config', `cannot read keypair: ${detail}`);
  }
  let keypair: unknown;
  try {
    keypair = web3.Keypair.fromSecretKey(Uint8Array.from(secret));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ChainError('chain-config', `keypair file is not a secret key: ${detail}`);
  }
  const connection = new web3.Connection(config.rpcUrl, 'confirmed');
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(keypair), {
    commitment: 'confirmed',
  });
  return sdk.PmAmmClient.fromProvider(
    provider,
    new web3.PublicKey(config.programId),
    new web3.PublicKey(config.collateralMint),
  );
}


function sendFailure(action: string, error: unknown): ChainError {
  const detail = error instanceof Error ? error.message : String(error);
  return new ChainError('chain-send', `${action} failed: ${detail}`);
}

/**
 * Opens a pm-AMM binary market for a published spec.
 *
 * The chain takes a name and a duration, not the spec: the signed terms stay in
 * the market file, and its id is what identifies the market off chain. This
 * only makes the question tradeable.
 */
export async function createOnChain(
  config: ChainConfig,
  spec: ChainMarketSpec,
  options: CreateOnChainOptions,
): Promise<OnChainMarket> {
  if (!Number.isInteger(options.durationSecs) || options.durationSecs < MIN_DURATION_SECS) {
    throw new ChainError(
      'chain-input',
      `duration must be an integer of at least ${MIN_DURATION_SECS} seconds`,
    );
  }
  if (!Number.isInteger(options.initialPriceBps) ||
    options.initialPriceBps < 100 ||
    options.initialPriceBps > 9900) {
    throw new ChainError('chain-input', 'initial price must be 100 to 9900 basis points');
  }
  const client = await loadClient(config);
  try {
    return await client.send.createMarket({
      name: marketName(spec),
      durationSecs: options.durationSecs,
      initialPriceBps: options.initialPriceBps,
      depositUsdc: options.depositUsdc,
    });
  } catch (error) {
    throw sendFailure('createMarket', error);
  }
}

/** Every bound the program enforces, checked before a transaction is built. */
function assertVaultCreateOptions(options: VaultCreateOptions): void {
  const nameBytes = Buffer.byteLength(options.name, 'utf8');
  if (nameBytes === 0 || nameBytes > MAX_NAME_BYTES) {
    throw new ChainError('chain-input', `vault name must be 1 to ${MAX_NAME_BYTES} bytes`);
  }
  const { commitDurationSecs, marketDurationSecs } = options;
  if (
    !Number.isInteger(commitDurationSecs) ||
    commitDurationSecs < MIN_COMMIT_SECS ||
    commitDurationSecs > MAX_COMMIT_SECS
  ) {
    throw new ChainError(
      'chain-input',
      `commit duration must be ${MIN_COMMIT_SECS} to ${MAX_COMMIT_SECS} seconds`,
    );
  }
  if (!Number.isInteger(marketDurationSecs) || marketDurationSecs < MIN_VAULT_MARKET_SECS) {
    throw new ChainError(
      'chain-input',
      `market duration must be at least ${MIN_VAULT_MARKET_SECS} seconds`,
    );
  }
  if (!Number.isFinite(options.minTotalUsdc) || options.minTotalUsdc < 0) {
    throw new ChainError('chain-input', 'minimum total must be zero or more');
  }
  if (!Number.isInteger(options.lpBps) || options.lpBps < 0 || options.lpBps > 10_000) {
    throw new ChainError('chain-input', 'lp share must be 0 to 10000 basis points');
  }
}

/**
 * Opens a bet vault: the stake-then-launch flow that settles from the pot.
 *
 * The vault is the market's only authority, so the name and the windows are set
 * here and the stake-implied price is set later, at launch, by the stakes.
 */
export async function createVaultOnChain(
  config: ChainConfig,
  options: VaultCreateOptions,
): Promise<OnChainVault> {
  assertVaultCreateOptions(options);
  const web3 = require('@solana/web3.js') as Web3;
  const client = await loadClient(config);
  try {
    return await client.send.createBetVault({
      name: options.name,
      commitDurationSecs: options.commitDurationSecs,
      marketDurationSecs: options.marketDurationSecs,
      minTotal: options.minTotalUsdc,
      lpBps: options.lpBps,
      ...(options.resolver === undefined
        ? {}
        : { resolver: new web3.PublicKey(options.resolver) }),
    });
  } catch (error) {
    throw sendFailure('createBetVault', error);
  }
}

/**
 * Stakes collateral on one side of a bet vault before it launches.
 *
 * This is the pulse bet: yes is riding the trend, no is fading it. The stake
 * fixes the odds every later staker on both sides is paid at.
 */
export async function commitOnChain(
  config: ChainConfig,
  vault: string,
  side: ResolutionOutcome,
  amountUsdc: number,
): Promise<string> {
  if (vault.length === 0) {
    throw new ChainError('chain-input', 'bet vault address is empty');
  }
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0) {
    throw new ChainError('chain-input', 'stake must be greater than zero');
  }
  const web3 = require('@solana/web3.js') as Web3;
  const client = await loadClient(config);
  try {
    return await client.send.betCommit(new web3.PublicKey(vault), side, amountUsdc);
  } catch (error) {
    throw sendFailure('betCommit', error);
  }
}

/**
 * Opens the vault's market at the stake-implied odds once staking has closed.
 *
 * Launch is what makes the position tradeable: before it there is only a stake,
 * after it the stake is a side of a live market that can be sold.
 */
export async function launchVaultOnChain(
  config: ChainConfig,
  vault: string,
): Promise<OnChainLaunchedVault> {
  if (vault.length === 0) {
    throw new ChainError('chain-input', 'bet vault address is empty');
  }
  const web3 = require('@solana/web3.js') as Web3;
  const client = await loadClient(config);
  try {
    return await client.send.launchBetVault(new web3.PublicKey(vault));
  } catch (error) {
    throw sendFailure('launchBetVault', error);
  }
}

/** Carries a settlement decided off chain to the vault. Resolver only. */
export async function resolveVaultOnChain(
  config: ChainConfig,
  vault: string,
  outcome: ResolutionOutcome,
): Promise<string> {
  if (vault.length === 0) {
    throw new ChainError('chain-input', 'bet vault address is empty');
  }
  const web3 = require('@solana/web3.js') as Web3;
  const client = await loadClient(config);
  try {
    return await client.send.resolveBetVault(new web3.PublicKey(vault), outcome);
  } catch (error) {
    throw sendFailure('resolveBetVault', error);
  }
}

/** Freezes the pot after resolution so claims pay against a fixed denominator. */
export async function settleVaultOnChain(
  config: ChainConfig,
  vault: string,
): Promise<string> {
  if (vault.length === 0) {
    throw new ChainError('chain-input', 'bet vault address is empty');
  }
  const web3 = require('@solana/web3.js') as Web3;
  const client = await loadClient(config);
  try {
    return await client.send.settleBetVault(new web3.PublicKey(vault));
  } catch (error) {
    throw sendFailure('settleBetVault', error);
  }
}

/** Pays one staker: pool times their stake over the winning stake total. */
export async function claimBetOnChain(
  config: ChainConfig,
  vault: string,
): Promise<string> {
  if (vault.length === 0) {
    throw new ChainError('chain-input', 'bet vault address is empty');
  }
  const web3 = require('@solana/web3.js') as Web3;
  const client = await loadClient(config);
  try {
    return await client.send.claimBet(new web3.PublicKey(vault));
  } catch (error) {
    throw sendFailure('claimBet', error);
  }
}

/**
 * Resolves an existing pm-AMM market to the settlement's outcome.
 *
 * The outcome is decided off the signed snapshot; this only carries it to the
 * chain. The signer must be the market authority, because pm-AMM has no oracle:
 * resolution is an admin action, which is exactly the trust this design makes
 * explicit.
 */
export async function resolveOnChain(
  config: ChainConfig,
  market: string,
  outcome: ResolutionOutcome,
): Promise<string> {
  if (market.length === 0) {
    throw new ChainError('chain-input', 'market address is empty');
  }
  const client = await loadClient(config);
  try {
    return await client.send.resolveMarket(market, outcome);
  } catch (error) {
    throw sendFailure('resolveMarket', error);
  }
}
