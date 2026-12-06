import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@solana/web3.js';
import { harness, request, vault } from './harness.ts';

function selfHarness() {
  const owner = Keypair.generate();
  const accountId = `solana:${owner.publicKey.toBase58()}`;
  const built = harness({
    verify: async (authorization) => (authorization === 'Bearer good' ? accountId : null),
  });
  return { owner, accountId, ...built };
}

test('wallet sign-in reads the wallet it proved and sends no demo funds', async () => {
  const { handler, chain, store, owner } = selfHarness();
  const response = await handler.fetch(request('/wallet'));
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    address: string;
    mode: string;
    custodial: boolean;
    funded: boolean;
  };
  assert.equal(body.address, owner.publicKey.toBase58());
  assert.equal(body.mode, 'self');
  assert.equal(body.custodial, false);
  assert.equal(body.funded, true);
  assert.deepEqual(chain.calls, []);
  assert.equal(store.wallets.size, 0);
});

test('a self-custody stake is unsigned until the browser confirms it', async () => {
  const { handler, chain, store, owner } = selfHarness();
  chain.current = vault();
  const prepared = await handler.fetch(
    request('/wallet/stake', {
      method: 'POST',
      body: { vault: vault().vault, side: 'yes', amount: 5 },
    }),
  );
  assert.equal(prepared.status, 200);
  const unsigned = (await prepared.json()) as { transaction: string; mode: string };
  assert.equal(unsigned.transaction, 'unsigned-stake');
  assert.equal(unsigned.mode, 'self');
  assert.deepEqual(chain.stakes, []);
  assert.equal(store.trades.length, 0);

  const confirmed = await handler.fetch(
    request('/wallet/stake/confirm', {
      method: 'POST',
      body: { vault: vault().vault, side: 'yes', amount: 5, signature: 'browser-signature' },
    }),
  );
  assert.equal(confirmed.status, 200);
  const trader = store.trades.find((trade) => trade.role === 'trader');
  assert.equal(trader?.address, owner.publicKey.toBase58());
  assert.equal(trader?.signature, 'browser-signature');
});

test('confirming the same self-custody stake twice does not trade twice', async () => {
  const { handler, chain, store } = selfHarness();
  chain.current = vault();
  const body = { vault: vault().vault, side: 'yes', amount: 5, signature: 'one-signature' };
  const first = await handler.fetch(request('/wallet/stake/confirm', { method: 'POST', body }));
  assert.equal(first.status, 200);
  const afterFirst = store.trades.length;

  const second = await handler.fetch(request('/wallet/stake/confirm', { method: 'POST', body }));
  assert.equal(second.status, 200);
  const duplicate = (await second.json()) as { duplicate: boolean; agent: null };
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.agent, null);
  assert.equal(store.trades.length, afterFirst);
});

test('a self-custody stake is not recorded without a confirmed transaction', async () => {
  const { handler, chain, store } = selfHarness();
  chain.current = vault();
  chain.confirmed = false;
  const response = await handler.fetch(
    request('/wallet/stake/confirm', {
      method: 'POST',
      body: { vault: vault().vault, side: 'no', amount: 2, signature: 'unconfirmed' },
    }),
  );
  assert.equal(response.status, 409);
  assert.equal(store.trades.length, 0);
});

test('a self-custody claim is returned for the wallet to sign', async () => {
  const { handler, chain } = selfHarness();
  chain.current = vault({ settled: true });
  const response = await handler.fetch(
    request('/wallet/claim', { method: 'POST', body: { vault: vault().vault } }),
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { transaction: string; mode: string };
  assert.equal(body.transaction, 'unsigned-claim');
  assert.equal(body.mode, 'self');
  assert.deepEqual(chain.claims, []);
});

test('a self-custody wallet cannot make the service withdraw for it', async () => {
  const { handler, chain } = selfHarness();
  const response = await handler.fetch(
    request('/wallet/withdraw', {
      method: 'POST',
      body: { address: Keypair.generate().publicKey.toBase58(), amount: 1 },
    }),
  );
  assert.equal(response.status, 409);
  assert.deepEqual(chain.withdrawals, []);
});
