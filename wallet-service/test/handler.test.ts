import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair, PublicKey } from '@solana/web3.js';
import { marketPda } from '@pulse/pm-amm-tx';
import { harness, market, MINT, PROGRAM_ID, request, vault } from './harness.ts';

test('a request without a verified token gets nothing', async () => {
  const { handler } = harness();
  const response = await handler.fetch(request('/wallet', { auth: false }));
  assert.equal(response.status, 401);
});

test('a wallet challenge is issued without a session', async () => {
  const { handler } = harness();
  const response = await handler.fetch(
    request('/wallet/auth/challenge', {
      method: 'POST',
      body: { address: Keypair.generate().publicKey.toBase58() },
      auth: false,
    }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { message: string };
  assert.match(body.message, /^https:\/\/app\.test challenge for/);
});

test('a wallet sign-in returns the session the service minted', async () => {
  const { handler } = harness();
  const response = await handler.fetch(
    request('/wallet/auth', {
      method: 'POST',
      body: { message: 'https://app.test challenge for 7xK', signature: 'sig' },
      auth: false,
    }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { token: string; address: string };
  assert.equal(body.token, 'wallet-session');
  assert.equal(body.address, '7xK');
});

test('the first visit provisions one wallet and funds it once', async () => {
  const { handler, store, chain } = harness();
  const first = await handler.fetch(request('/wallet'));
  assert.equal(first.status, 200);
  const body = (await first.json()) as {
    address: string;
    funded: boolean;
    collateral: number;
    collateralMint: string;
    collateralDecimals: number;
    faucetUrl: string | null;
  };
  assert.equal(body.address, store.wallets.get('user-1')?.address);
  assert.equal(body.funded, true);
  assert.equal(body.collateral, 50);
  assert.equal(body.collateralMint, MINT.toBase58());
  assert.equal(body.collateralDecimals, 6);
  assert.equal(body.faucetUrl, 'https://faucet.test');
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

test('a redemption waits for the market to resolve', async () => {
  const { handler, chain } = harness();
  chain.listed = market();
  const response = await handler.fetch(
    request('/wallet/redeem', { method: 'POST', body: { market: market().market } }),
  );
  assert.equal(response.status, 409);
  assert.deepEqual(chain.redemptions, []);
});

test('a redemption on a resolved market is signed for the token holder', async () => {
  const { handler, chain } = harness();
  chain.listed = market({ resolved: true, winningSide: 1 });
  const response = await handler.fetch(
    request('/wallet/redeem', { method: 'POST', body: { market: market().market } }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { signature: string; market: string };
  assert.equal(body.signature, 'redeem-signature');
  assert.equal(body.market, market().market);
  assert.deepEqual(chain.redemptions, [market().market]);
});

test('a redemption with no tokens on the winning side is refused', async () => {
  const { handler, chain } = harness();
  chain.listed = market({ resolved: true, winningSide: 2 });
  const response = await handler.fetch(
    request('/wallet/redeem', { method: 'POST', body: { market: market().market } }),
  );
  assert.equal(response.status, 409);
  assert.match(((await response.json()) as { error: string }).error, /winning side/);
  assert.deepEqual(chain.redemptions, []);
});

test('a withdrawal sends the free balance to the address it names', async () => {
  const { handler, chain } = harness();
  const destination = Keypair.generate().publicKey.toBase58();
  const response = await handler.fetch(
    request('/wallet/withdraw', {
      method: 'POST',
      body: { address: destination, amount: 12.5 },
    }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    signature: string;
    amount: number;
    address: string;
  };
  assert.equal(body.signature, 'withdraw-signature');
  assert.equal(body.amount, 12.5);
  assert.equal(body.address, destination);
  assert.deepEqual(chain.withdrawals[0], { destination, amount: 12_500_000n });
});

test('a withdrawal above the balance is refused before signing', async () => {
  const { handler, chain } = harness();
  chain.heldCollateral = 3;
  const response = await handler.fetch(
    request('/wallet/withdraw', {
      method: 'POST',
      body: { address: Keypair.generate().publicKey.toBase58(), amount: 5 },
    }),
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /holds 3\.00 USDC/);
  assert.deepEqual(chain.withdrawals, []);
});

test('a withdrawal to the wallet itself is refused', async () => {
  const { handler, store, chain } = harness();
  await handler.fetch(request('/wallet'));
  const own = store.wallets.get('user-1')?.address ?? '';
  const response = await handler.fetch(
    request('/wallet/withdraw', { method: 'POST', body: { address: own, amount: 1 } }),
  );
  assert.equal(response.status, 409);
  assert.deepEqual(chain.withdrawals, []);
});

test('a withdrawal without a verified token gets nothing', async () => {
  const { handler, chain } = harness();
  const response = await handler.fetch(
    request('/wallet/withdraw', {
      method: 'POST',
      body: { address: Keypair.generate().publicKey.toBase58(), amount: 1 },
      auth: false,
    }),
  );
  assert.equal(response.status, 401);
  assert.deepEqual(chain.withdrawals, []);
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
  chain.heldCollateral = 3;
  const response = await handler.fetch(
    request('/wallet/stake', { method: 'POST', body: { vault: vault().vault, side: 'yes', amount: 5 } }),
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /holds 3\.00 USDC and this stake is 5\.00/);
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
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://app.test');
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
