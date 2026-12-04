import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { betVaultPda, marketPda, type MarketRead, type SwapDirection, type VaultRead } from '@pulse/pm-amm-tx';
import type { Chain, PulseInput } from '../src/chain.ts';
import type { WalletConfig } from '../src/config.ts';
import { createHandler, type HandlerDeps, type WalletAccounts } from '../src/handler.ts';
import type { StakeRecord, StakeView, StoredWallet } from '../src/store.ts';

const ORIGIN = 'https://app.test';
const PROGRAM_ID = new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
const MINT = new PublicKey('FLPyUfeBk3fviNUYm1GvZXqEZrPap1DMbKpVaZThiznc');
const USER = Keypair.generate();

const CONFIG: WalletConfig = {
  rpcUrl: 'http://localhost',
  programId: PROGRAM_ID,
  collateralMint: MINT,
  collateralDecimals: 6,
  resolver: new PublicKey('HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP'),
  demoLamports: 20_000_000n,
  demoTokenBaseUnits: 50_000_000n,
  maxStakeBaseUnits: 1_000_000_000n,
  agentStakeBaseUnits: 5_000_000n,
  allowedOrigins: [ORIGIN],
};

function vault(overrides: Partial<VaultRead> = {}): VaultRead {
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

function market(overrides: Partial<MarketRead> = {}): MarketRead {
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
  collateral = 50;

  async claim(_wallet: Keypair, address: PublicKey): Promise<string> {
    this.claims.push(address.toBase58());
    return 'claim-signature';
  }

  async fund(): Promise<{ sol: boolean; tokens: boolean }> {
    this.calls.push('fund');
    return { sol: true, tokens: true };
  }

  async balances(): Promise<{ sol: number; collateral: number }> {
    return { sol: 0.02, collateral: this.collateral };
  }

  async readVault(): Promise<VaultRead | null> {
    return this.current;
  }

  async create(_wallet: Keypair, input: PulseInput): Promise<{ vault: PublicKey; vaultId: bigint; signature: string }> {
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

function harness(options: Partial<HandlerDeps> = {}) {
  const store = new FakeStore();
  const chain = new FakeChain();
  const handler = createHandler({
    verify: async (authorization) => (authorization === 'Bearer good' ? 'user-1' : null),
    store,
    chain,
    config: CONFIG,
    ...options,
  });
  return { handler, store, chain };
}

function request(path: string, init: { method?: string; body?: unknown; auth?: boolean; origin?: string } = {}): Request {
  const headers: Record<string, string> = { origin: init.origin ?? ORIGIN };
  if (init.auth !== false) headers.authorization = 'Bearer good';
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`https://fn.test${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

test('a request without a verified token gets nothing', async () => {
  const { handler } = harness();
  const response = await handler.fetch(request('/wallet', { auth: false }));
  assert.equal(response.status, 401);
});

test('the first visit provisions one wallet and funds it once', async () => {
  const { handler, store, chain } = harness();
  const first = await handler.fetch(request('/wallet'));
  assert.equal(first.status, 200);
  const body = (await first.json()) as { address: string; funded: boolean; collateral: number };
  assert.equal(body.address, USER.publicKey.toBase58());
  assert.equal(body.funded, true);
  assert.equal(body.collateral, 50);
  assert.deepEqual(chain.calls, ['fund']);

  await handler.fetch(request('/wallet'));
  assert.deepEqual(chain.calls, ['fund']);
  assert.equal(store.wallets.size, 1);
});

test('a claim waits for the vault to settle', async () => {
  const { handler, chain } = harness();
  const response = await handler.fetch(
    request('/wallet/claim', { method: 'POST', body: { vault: vault().vault } }),
  );
  assert.equal(response.status, 409);
  assert.deepEqual(chain.claims, []);
});

test('a claim on a settled vault is signed for the position owner', async () => {
  const { handler, chain } = harness();
  chain.current = vault({ settled: true, winningSide: 1 });
  const response = await handler.fetch(
    request('/wallet/claim', { method: 'POST', body: { vault: vault().vault } }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(chain.claims, [vault().vault]);
});

test('a stake is signed for the token holder with the amount in base units', async () => {
  const { handler, chain } = harness();
  const response = await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: { vault: vault().vault, side: 'yes', amount: 5 } }),
  );
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { signature: string }).signature, 'stake-signature');
  assert.deepEqual(chain.stakes[0], { side: 'yes', amount: 5_000_000n });
});

test('a stake is answered with the agent taking the other side', async () => {
  const { handler, chain, store } = harness();
  const payload = { vault: vault().vault, side: 'yes', amount: 10 };
  const response = await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: payload }),
  );
  assert.equal(response.status, 200);
  const answer = (await response.json()) as {
    agent: { ok: boolean; side: string; amount: number; reason: string };
  };
  const agent = answer.agent;
  assert.equal(agent.ok, true);
  assert.equal(agent.side, 'no');
  assert.equal(agent.amount, 5);
  assert.match(agent.reason, /takes NO/);
  assert.ok(chain.stakes[1]);
  assert.deepEqual(chain.stakes[1], { side: 'no', amount: 5_000_000n });
  assert.equal(store.trades.length, 2);
  assert.equal(store.trades[0]?.role, 'agent');
});

test('the public book lists both buyers with their transactions', async () => {
  const { handler } = harness();
  await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: { vault: vault().vault, side: 'yes', amount: 10 } }),
  );
  const response = await handler.fetch(request(`/trades?vault=${vault().vault}`, { auth: false }));
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    trades: Array<{ role: string; side: string; amount: number; signature: string }>;
  };
  assert.equal(body.trades.length, 2);
  assert.deepEqual(
    body.trades.map((trade) => trade.role).sort(),
    ['agent', 'trader'],
  );
  assert.equal(body.trades[0]?.signature, 'stake-signature');
});

test('a stake on a pulse with another mint is refused before signing', async () => {
  const { handler, chain } = harness();
  chain.current = vault({ collateralMint: PublicKey.default.toBase58() });
  const response = await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: { vault: vault().vault, side: 'no', amount: 5 } }),
  );
  assert.equal(response.status, 409);
  assert.equal(chain.wager, null);
});

test('a stake the wallet cannot cover names the balance instead of the program', async () => {
  const { handler, chain } = harness();
  chain.collateral = 3;
  const response = await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: { vault: vault().vault, side: 'yes', amount: 5 } }),
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /holds 3\.00 test dollars and this stake is 5\.00/);
  assert.equal(chain.wager, null);
});

test('a stake after the window closes is refused', async () => {
  const { handler, chain } = harness();
  const closed = vault({ commitEndTs: 1 });
  chain.current = closed;
  const response = await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: { vault: closed.vault, side: 'yes', amount: 5 } }),
  );
  assert.equal(response.status, 409);
});

test('a launch before the stake window closes is refused', async () => {
  const { handler, chain } = harness();
  const response = await handler.fetch(
    request('/wallet/launch', { method: 'POST', body: { vault: vault().vault } }),
  );
  assert.equal(response.status, 409);
  assert.deepEqual(chain.calls, []);
});

test('a launch by a wallet that did not open the pulse is refused', async () => {
  const { handler, chain } = harness();
  chain.current = vault({ commitEndTs: 1, authority: Keypair.generate().publicKey.toBase58() });
  const response = await handler.fetch(
    request('/wallet/launch', { method: 'POST', body: { vault: vault().vault } }),
  );
  assert.equal(response.status, 403);
  assert.deepEqual(chain.calls, []);
});

test('a launch below the stake minimum is refused with the shortfall', async () => {
  const { handler, chain } = harness();
  chain.current = vault({ commitEndTs: 1, yesTotal: '5000000', minTotal: '20000000' });
  const response = await handler.fetch(
    request('/wallet/launch', { method: 'POST', body: { vault: vault().vault } }),
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /cannot open trading: 5\.00 is staked and a pulse needs 20\.00/);
  assert.deepEqual(chain.calls, []);
});

test('a launch after the stake window opens a market for the owner', async () => {
  const { handler, chain } = harness();
  chain.current = vault({ commitEndTs: 1 });
  const response = await handler.fetch(
    request('/wallet/launch', { method: 'POST', body: { vault: vault().vault } }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { signature: string; market: string };
  assert.equal(body.signature, 'launch-signature');
  assert.equal(body.market, marketPda(42n, PROGRAM_ID).toBase58());
});

test('a create is pinned to the configured resolver and returns its id', async () => {
  const { handler, chain } = harness();
  const response = await handler.fetch(
    request('/wallet/pulse', {
      method: 'POST',
      body: { name: 'PULSE X', commitSecs: 300, marketSecs: 86_400, minTotal: 20, lpBps: 5000 },
    }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { vaultId: string };
  assert.equal(body.vaultId, '7');
  assert.deepEqual(chain.calls, ['create']);
});

test('an unlisted origin cannot read a response', async () => {
  const { handler } = harness();
  const response = await handler.fetch(request('/wallet', { origin: 'https://evil.test' }));
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('the preflight names the site origin', async () => {
  const { handler } = harness();
  const response = await handler.fetch(request('/wallet', { method: 'OPTIONS' }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
});

test('a live market is readable without a token', async () => {
  const { handler, chain } = harness();
  chain.listed = market();
  const response = await handler.fetch(
    request(`/market?market=${market().market}`, { auth: false }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { name: string };
  assert.equal(body.name, 'PULSE LIVE');
});

test('a buy is signed for the token holder with the amount in base units', async () => {
  const { handler, chain } = harness();
  chain.listed = market();
  const response = await handler.fetch(
    request('/wallet/swap', {
      method: 'POST',
      body: { market: market().market, direction: 'usdcToYes', amount: 5 },
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(chain.swaps, [
    { direction: 'usdcToYes', amount: 5_000_000n, minOutput: 0n },
  ]);
});

test('the token balances are read for the signed-in wallet', async () => {
  const { handler, chain } = harness();
  chain.listed = market();
  const response = await handler.fetch(
    request(`/wallet/tokens?market=${market().market}`),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { yes: number; no: number };
  assert.equal(body.yes, 1.5);
  assert.equal(body.no, 0);
});

test('a market that has ended is refused before signing', async () => {
  const { handler, chain } = harness();
  chain.listed = market({ endTs: 1 });
  const response = await handler.fetch(
    request('/wallet/swap', {
      method: 'POST',
      body: { market: market().market, direction: 'usdcToYes', amount: 5 },
    }),
  );
  assert.equal(response.status, 409);
  assert.equal(chain.calls.includes('swap'), false);
});
