import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { betVaultPda, marketPda, type VaultRead } from '@pulse/pm-amm-tx';
import type { Chain, PulseInput } from '../src/chain.ts';
import type { WalletConfig } from '../src/config.ts';
import { createHandler, type HandlerDeps, type WalletAccounts } from '../src/handler.ts';
import type { StoredWallet } from '../src/store.ts';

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

class FakeStore implements WalletAccounts {
  readonly wallets = new Map<string, StoredWallet>();
  claimed = false;

  async get(accountId: string): Promise<StoredWallet | null> {
    return this.wallets.get(accountId) ?? null;
  }

  async provision(accountId: string): Promise<StoredWallet> {
    const existing = this.wallets.get(accountId);
    if (existing !== undefined) return existing;
    const wallet: StoredWallet = {
      address: USER.publicKey.toBase58(),
      secretKey: USER.secretKey,
      fundedAt: null,
    };
    this.wallets.set(accountId, wallet);
    return wallet;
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
  wager: { side: string; amount: bigint } | null = null;
  collateral = 50;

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
    return 'stake-signature';
  }

  async launch(): Promise<{ market: PublicKey; signature: string }> {
    this.calls.push('launch');
    return { market: marketPda(42n, PROGRAM_ID), signature: 'launch-signature' };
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

test('a stake is signed for the token holder with the amount in base units', async () => {
  const { handler, chain } = harness();
  const response = await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: { vault: vault().vault, side: 'yes', amount: 5 } }),
  );
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { signature: string }).signature, 'stake-signature');
  assert.deepEqual(chain.wager, { side: 'yes', amount: 5_000_000n });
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
