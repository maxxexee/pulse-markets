import { Keypair, PublicKey } from '@solana/web3.js';
import {
  betVaultPda,
  marketPda,
  type MarketRead,
  type SwapDirection,
  type VaultRead,
} from '@pulse/pm-amm-tx';
import type { Chain, PulseInput } from '../src/chain.ts';
import type { WalletConfig } from '../src/config.ts';
import { createHandler, type HandlerDeps, type WalletAccounts } from '../src/handler.ts';
import type { StakeRecord, StakeView, StoredWallet } from '../src/store.ts';
import type { WalletSessions } from '../src/wallet-auth.ts';

const ORIGIN = 'https://app.test';
export const PROGRAM_ID = new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
export const MINT = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const USER = Keypair.generate();

const CONFIG: WalletConfig = {
  rpcUrl: 'http://localhost',
  programId: PROGRAM_ID,
  collateralMint: MINT,
  collateralDecimals: 6,
  resolver: new PublicKey('HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP'),
  demoLamports: 20_000_000n,
  demoTokenBaseUnits: 0n,
  faucetUrl: 'https://faucet.test',
  maxStakeBaseUnits: 1_000_000_000n,
  agentStakeBaseUnits: 5_000_000n,
  allowedOrigins: [ORIGIN],
};

export function vault(overrides: Partial<VaultRead> = {}): VaultRead {
  return {
    vault: betVaultPda(42n, PROGRAM_ID).toBase58(),
    authority: USER.publicKey.toBase58(),
    resolver: CONFIG.resolver.toBase58(),
    name: 'PULSE X',
    collateralMint: MINT.toBase58(),
    commitEndTs: Math.floor(Date.now() / 1000) + 600,
    marketEndTs: 0,
    yesTotal: '0',
    noTotal: '0',
    minTotal: '0',
    commitCount: 0,
    launched: false,
    priceBps: 0,
    market: PublicKey.default.toBase58(),
    settled: false,
    winningSide: 0,
    payoutPool: '0',
    paidOut: '0',
    refunding: false,
    voided: false,
    ...overrides,
  };
}

export function market(overrides: Partial<MarketRead> = {}): MarketRead {
  return {
    market: betVaultPda(42n, PROGRAM_ID).toBase58(),
    authority: betVaultPda(42n, PROGRAM_ID).toBase58(),
    marketId: '42',
    collateralMint: MINT.toBase58(),
    yesMint: PublicKey.default.toBase58(),
    noMint: PublicKey.default.toBase58(),
    vault: PublicKey.default.toBase58(),
    endTs: Math.floor(Date.now() / 1000) + 600,
    lZero: '0',
    reserveYes: '0',
    reserveNo: '0',
    resolved: false,
    winningSide: 0,
    name: 'PULSE LIVE',
    ...overrides,
  };
}

class FakeStore implements WalletAccounts {
  readonly wallets = new Map<string, StoredWallet>();
  readonly trades: StakeView[] = [];
  claimed = false;

  async get(accountId: string): Promise<StoredWallet | null> {
    return this.wallets.get(accountId) ?? null;
  }

  async provision(accountId: string): Promise<StoredWallet> {
    const existing = this.wallets.get(accountId);
    if (existing !== undefined) return existing;
    const key = accountId === 'user-1' ? USER : Keypair.generate();
    const wallet: StoredWallet = {
      address: key.publicKey.toBase58(),
      secretKey: key.secretKey,
      fundedAt: null,
    };
    this.wallets.set(accountId, wallet);
    return wallet;
  }

  async recordStake(record: StakeRecord): Promise<void> {
    this.trades.unshift({
      vault: record.vault,
      address: record.address,
      role: record.role,
      side: record.side,
      amount: Number(record.amountBase) / 10 ** record.decimals,
      signature: record.signature,
      note: record.note,
      at: new Date().toISOString(),
    });
  }

  async hasStake(signature: string): Promise<boolean> {
    return this.trades.some((trade) => trade.signature === signature);
  }

  async publicStakes(vault: string, limit: number): Promise<readonly StakeView[]> {
    return this.trades.filter((trade) => trade.vault === vault).slice(0, limit);
  }

  async agentStakes(limit: number): Promise<readonly StakeView[]> {
    return this.trades.filter((trade) => trade.role === 'agent').slice(0, limit);
  }

  async claimFunding(): Promise<boolean> {
    if (this.claimed) return false;
    this.claimed = true;
    return true;
  }

  async finishFunding(accountId: string, funded: boolean): Promise<void> {
    const wallet = this.wallets.get(accountId);
    if (wallet === undefined || !funded) return;
    this.wallets.set(accountId, { ...wallet, fundedAt: new Date().toISOString() });
  }
}

class FakeChain implements Chain {
  readonly calls: string[] = [];
  current: VaultRead | null = vault();
  listed: MarketRead | null = null;
  wager: { side: string; amount: bigint } | null = null;
  readonly stakes: Array<{ side: string; amount: bigint }> = [];
  readonly swaps: Array<{ direction: SwapDirection; amount: bigint; minOutput: bigint }> = [];
  readonly claims: string[] = [];
  readonly redemptions: string[] = [];
  readonly withdrawals: Array<{ destination: string; amount: bigint }> = [];
  readonly prepared: string[] = [];
  heldCollateral = 50;
  confirmed = true;

  async prepareStake(): Promise<{ transaction: string }> {
    this.calls.push('prepare-stake');
    this.prepared.push('stake');
    return { transaction: 'unsigned-stake' };
  }

  async prepareCreate(): Promise<{ transaction: string; vault: string; vaultId: string }> {
    this.calls.push('prepare-create');
    return { transaction: 'unsigned-create', vault: betVaultPda(7n, PROGRAM_ID).toBase58(), vaultId: '7' };
  }

  async prepareLaunch(): Promise<{ transaction: string; market: string }> {
    this.calls.push('prepare-launch');
    return { transaction: 'unsigned-launch', market: marketPda(42n, PROGRAM_ID).toBase58() };
  }

  async prepareSwap(): Promise<{ transaction: string }> {
    this.calls.push('prepare-swap');
    return { transaction: 'unsigned-swap' };
  }

  async prepareClaim(): Promise<{ transaction: string }> {
    this.calls.push('prepare-claim');
    return { transaction: 'unsigned-claim' };
  }

  async prepareRedeem(): Promise<{ transaction: string }> {
    this.calls.push('prepare-redeem');
    return { transaction: 'unsigned-redeem' };
  }

  async confirmSignature(): Promise<boolean> {
    return this.confirmed;
  }

  async collateral(): Promise<bigint> {
    return BigInt(Math.round(this.heldCollateral * 1_000_000));
  }

  async withdraw(
    _wallet: Keypair,
    destination: PublicKey,
    amount: bigint,
  ): Promise<string> {
    this.calls.push('withdraw');
    this.withdrawals.push({ destination: destination.toBase58(), amount });
    return 'withdraw-signature';
  }

  async claim(_wallet: Keypair, address: PublicKey): Promise<string> {
    this.claims.push(address.toBase58());
    return 'claim-signature';
  }

  async redeem(_wallet: Keypair, marketAddress: PublicKey): Promise<string> {
    this.redemptions.push(marketAddress.toBase58());
    return 'redeem-signature';
  }

  async fund(): Promise<{ sol: boolean; tokens: boolean }> {
    this.calls.push('fund');
    return { sol: true, tokens: true };
  }

  async balances(): Promise<{ sol: number; collateral: number }> {
    return { sol: 0.02, collateral: this.heldCollateral };
  }

  async readVault(): Promise<VaultRead | null> {
    return this.current;
  }

  async create(
    _wallet: Keypair,
    input: PulseInput,
  ): Promise<{ vault: PublicKey; vaultId: bigint; signature: string }> {
    this.calls.push('create');
    return { vault: betVaultPda(7n, PROGRAM_ID), vaultId: 7n, signature: `create-${input.name}` };
  }

  async stake(_wallet: Keypair, _vault: PublicKey, side: string, amount: bigint): Promise<string> {
    this.calls.push('stake');
    this.wager = { side, amount };
    this.stakes.push({ side, amount });
    return 'stake-signature';
  }

  async launch(): Promise<{ market: PublicKey; signature: string }> {
    this.calls.push('launch');
    return { market: marketPda(42n, PROGRAM_ID), signature: 'launch-signature' };
  }

  async readMarket(): Promise<MarketRead | null> {
    return this.listed;
  }

  async tokenBalances(): Promise<{ yes: number; no: number }> {
    return { yes: 1.5, no: 0 };
  }

  async swap(
    _wallet: Keypair,
    _market: PublicKey,
    direction: SwapDirection,
    amount: bigint,
    minOutput: bigint,
  ): Promise<string> {
    this.calls.push('swap');
    this.swaps.push({ direction, amount, minOutput });
    return 'swap-signature';
  }
}

const SESSIONS: WalletSessions = {
  async challenge(target, origin) {
    return {
      message: `${origin} challenge for ${target.toBase58()}`,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
  },
  async redeem(message) {
    return {
      token: 'wallet-session',
      address: message.split(' for ')[1] ?? PublicKey.default.toBase58(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
  },
};

export function harness(options: Partial<HandlerDeps> = {}) {
  const store = new FakeStore();
  const chain = new FakeChain();
  const handler = createHandler({
    verify: async (authorization) => (authorization === 'Bearer good' ? 'user-1' : null),
    store,
    chain,
    config: CONFIG,
    sessions: SESSIONS,
    ...options,
  });
  return { handler, store, chain };
}

export function request(
  path: string,
  init: { method?: string; body?: unknown; auth?: boolean; origin?: string } = {},
): Request {
  const headers: Record<string, string> = { origin: init.origin ?? ORIGIN };
  if (init.auth !== false) headers.authorization = 'Bearer good';
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`https://fn.test${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}
