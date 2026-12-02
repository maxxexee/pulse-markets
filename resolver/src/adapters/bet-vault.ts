/**
 * Reading a bet vault back from the chain.
 *
 * The program's own account is the source, so a number on the page is the number
 * the program stores. This is a read: nothing here builds or sends a transaction.
 */

import { ChainError, loadClient, type BetVaultLike, type ChainConfig } from './pm-amm.ts';

interface Web3 {
  PublicKey: new (value: string) => unknown;
}

/** Collateral amounts are integer base units; the site prints them at this scale. */
const COLLATERAL_DECIMALS = 6;

export interface ChainVaultState {
  readonly vault: string;
  readonly authority: string;
  readonly collateralMint: string;
  readonly name: string;
  readonly decimals: number;
  readonly commitEndTs: number;
  readonly marketEndTs: number;
  readonly yesTotal: string;
  readonly noTotal: string;
  /** Stakes on both sides, in base units. The pot before anything is deposited. */
  readonly stakeTotal: string;
  readonly minTotal: string;
  readonly commitCount: number;
  readonly launched: boolean;
  /** Odds of YES at launch in basis points, set by the stakes. */
  readonly priceBps: number;
  readonly market: string;
  readonly winningSide: number;
  readonly settled: boolean;
  readonly payoutPool: string;
  readonly paidOut: string;
  readonly refunding: boolean;
  readonly voided: boolean;
}

/**
 * Reads one bet vault as the site shows it, or null when the account is gone.
 *
 * Numbers come from the program's own account, so what the page shows is what
 * the chain stores. The market's live mark is deliberately absent: pm-AMM keeps
 * reserves, not a price, and inverting its curve here would put an
 * approximation on screen where a measured figure belongs.
 */
export async function readVaultState(
  config: ChainConfig,
  address: string,
): Promise<ChainVaultState | null> {
  const web3 = (await import('@solana/web3.js')) as unknown as Web3;
  let pda: unknown;
  try {
    pda = new web3.PublicKey(address);
  } catch {
    throw new ChainError('chain-input', `not a vault address: ${address}`);
  }
  const client = await loadClient(config);
  let vault: BetVaultLike | null;
  try {
    vault = await client.fetchBetVault(pda);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ChainError('chain-send', `reading vault ${address} failed: ${detail}`);
  }
  return vault === null ? null : toVaultState(address, vault);
}

/** The program account as plain strings, so nothing downstream holds a Bn or a key. */
function toVaultState(address: string, vault: BetVaultLike): ChainVaultState {
  const yes = BigInt(vault.yesTotal.toString());
  const no = BigInt(vault.noTotal.toString());
  return {
    vault: address,
    authority: vault.authority.toBase58(),
    collateralMint: vault.collateralMint.toBase58(),
    name: Buffer.from(vault.name).toString('utf8').replace(/\0+$/, ''),
    decimals: COLLATERAL_DECIMALS,
    commitEndTs: Number(vault.commitEndTs.toString()),
    marketEndTs: Number(vault.marketEndTs.toString()),
    yesTotal: yes.toString(),
    noTotal: no.toString(),
    stakeTotal: (yes + no).toString(),
    minTotal: vault.minTotal.toString(),
    commitCount: vault.commitCount,
    launched: vault.launched,
    priceBps: vault.priceBps,
    market: vault.market.toBase58(),
    winningSide: vault.winningSide,
    settled: vault.settled,
    payoutPool: vault.payoutPool.toString(),
    paidOut: vault.paidOut.toString(),
    refunding: vault.refunding,
    voided: vault.voided,
  };
}
