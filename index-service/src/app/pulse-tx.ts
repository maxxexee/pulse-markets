/**
 * Reads for the page: vault state, wallet balances, explorer links.
 *
 * Instruction encoding lives in `@pulse/pm-amm-tx`, shared with the wallet
 * service, so the browser and the server cannot disagree about bytes. This file
 * holds no key and signs nothing: stakes are built and signed by the wallet
 * service, and the page only reads the chain.
 */

import { Connection, PublicKey } from '@solana/web3.js';
import { decodeBetVault, userCollateralAta, type VaultRead } from '@pulse/pm-amm-tx';

export type { VaultRead };

export const CLUSTER = 'devnet';
export const RPC_URL = 'https://api.devnet.solana.com';
export const COLLATERAL_MINT = 'DAmJXCEBFggX9cKkpYTseaLtrsbnecJ8gZoCGGucfKCJ';
/** The demo collateral is a six decimal token, so one dollar is one million. */
export const COLLATERAL_DECIMALS = 6;
/**
 * The account that resolves a pulse from the signed snapshot.
 *
 * A pulse names this key as its resolver, so the outcome never comes from
 * whoever clicked. The key itself is never published, only its address.
 */
export const RESOLVER_AUTHORITY = 'HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP';

export interface WalletBalances {
  readonly sol: number;
  readonly collateral: number;
  readonly hasCollateralAccount: boolean;
}

let connectionCache: Connection | null = null;

export function connection(rpcUrl: string = RPC_URL): Connection {
  if (connectionCache === null) connectionCache = new Connection(rpcUrl, 'confirmed');
  return connectionCache;
}

export function explorerTx(signature: string): string {
  return `https://solscan.io/tx/${signature}?cluster=${CLUSTER}`;
}

export function explorerAccount(address: string): string {
  return `https://solscan.io/account/${address}?cluster=${CLUSTER}`;
}

export async function readVault(address: string): Promise<VaultRead | null> {
  const account = await connection().getAccountInfo(new PublicKey(address));
  if (account === null) return null;
  return decodeBetVault(address, account.data);
}

/** What the wallet can spend right now, read from devnet. */
export async function balances(owner: string): Promise<WalletBalances> {
  const key = new PublicKey(owner);
  const [lamports, account] = await Promise.all([
    connection().getBalance(key),
    connection().getAccountInfo(userCollateralAta(new PublicKey(COLLATERAL_MINT), key)),
  ]);
  let collateral = 0;
  if (account !== null && account.data.length >= 72) {
    const data = new DataView(account.data.buffer, account.data.byteOffset, account.data.byteLength);
    collateral = Number(data.getBigUint64(64, true)) / 10 ** COLLATERAL_DECIMALS;
  }
  return {
    sol: lamports / 1_000_000_000,
    collateral,
    hasCollateralAccount: account !== null,
  };
}
