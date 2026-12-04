/**
 * The page encodes the three bet vault instructions itself, because the SDK's
 * Anchor path cannot run in a browser. This test builds the same instructions
 * through the SDK and compares the bytes, the account list and every PDA, so the
 * hand-written encoder cannot drift from the program without a failure here.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnchorProvider } from '@anchor-lang/core';
import { PmAmmClient } from '@pm-amm/sdk';
import { Connection, PublicKey } from '@solana/web3.js';
import {
  betCommitIx,
  betPositionPda,
  betVaultPda,
  createBetVaultIx,
  launchBetVaultIx,
  marketVaultPda,
  swapIx,
  vaultCollateralAta,
} from '@pulse/pm-amm-tx';

const AUTHORITY = new PublicKey('HtKksj7hpYiHRcUt2ET21JD8V47B16ztYcs84HUv6dLP');
const MINT = new PublicKey('DAmJXCEBFggX9cKkpYTseaLtrsbnecJ8gZoCGGucfKCJ');
const VAULT = new PublicKey('7q1FnvySyY1mDGQQD2Kpqx2YwS6MtVaNEhxTWqiKHKx');
const VAULT_ID = 3141592653n;
const MARKET = new PublicKey('4oUEigMayG5rhZxzbF9uMiytMi39TzvSZ99UsVH93SGv');

/** No network: the client only needs a provider shape to derive instructions. */
function client(): PmAmmClient {
  const wallet = {
    publicKey: AUTHORITY,
    signTransaction: async (transaction: unknown) => transaction,
    signAllTransactions: async (transactions: unknown) => transactions,
  };
  const provider = new AnchorProvider(
    new Connection('https://api.devnet.solana.com', 'confirmed'),
    wallet as unknown as ConstructorParameters<typeof AnchorProvider>[1],
    { commitment: 'confirmed' },
  );
  return PmAmmClient.fromProvider(provider, new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y'), MINT);
}

function canonical(instruction: { data: Uint8Array; keys: readonly { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] }): string {
  return JSON.stringify({
    data: Buffer.from(instruction.data).toString('base64'),
    keys: instruction.keys.map((key) => [key.pubkey.toBase58(), key.isSigner, key.isWritable]),
  });
}

test('the page and the SDK build the same create instruction', async () => {
  const sdk = client();
  const mine = createBetVaultIx(AUTHORITY, {
    name: 'PULSE X',
    commitSecs: 3600,
    marketSecs: 86400,
    minTotal: 20,
    lpBps: 5000,
    vaultId: VAULT_ID,
  }, MINT);
  const theirs = await sdk.ix.initializeBetVault({
    authority: AUTHORITY,
    vaultId: VAULT_ID,
    name: 'PULSE X',
    commitDurationSecs: 3600,
    marketDurationSecs: 86400,
    minTotal: 20000000,
    lpBps: 5000,
  });
  assert.equal(canonical(mine.instruction), canonical(theirs));
  assert.equal(mine.vault.toBase58(), sdk.betVaultPda(VAULT_ID).toBase58());
  assert.equal(betVaultPda(VAULT_ID).toBase58(), mine.vault.toBase58());
});

test('both sides of a bet match the SDK', async () => {
  const sdk = client();
  for (const side of ['yes', 'no'] as const) {
    const mine = betCommitIx(AUTHORITY, VAULT, side, 5_000_000n, MINT);
    const theirs = await sdk.ix.betCommit({ signer: AUTHORITY, betVault: VAULT, side, amount: 5_000_000 });
    assert.equal(canonical(mine), canonical(theirs), `side ${side} differs`);
  }
  assert.equal(betPositionPda(VAULT, AUTHORITY).toBase58(), sdk.betPosition(VAULT, AUTHORITY).toBase58());
});

test('launch and every derived account match the SDK', async () => {
  const sdk = client();
  const mine = launchBetVaultIx(AUTHORITY, VAULT, 4242n, MINT);
  const theirs = await sdk.ix.launchBetVault({ payer: AUTHORITY, betVault: VAULT, marketId: 4242 });
  assert.equal(canonical(mine), canonical(theirs));
  assert.equal(vaultCollateralAta(MINT, VAULT).toBase58(), sdk.betVaultCollateral(VAULT).toBase58());
});

test('every swap direction matches the SDK', async () => {
  const sdk = client();
  // A vault-launched market is owned by the vault PDA, so the fee share goes to
  // the vault's token account and the account list carries it.
  const marketAuthority = marketVaultPda(MARKET);
  for (const direction of ['usdcToYes', 'usdcToNo', 'yesToUsdc', 'noToUsdc'] as const) {
    const mine = swapIx(AUTHORITY, {
      market: MARKET,
      direction,
      amountIn: 1_000_000n,
      minOutput: 0n,
      collateralMint: MINT,
      creatorAuthority: marketAuthority,
    });
    const theirs = await sdk.ix.swap({
      signer: AUTHORITY,
      market: MARKET,
      direction,
      amountIn: 1_000_000,
      minOutput: 0,
      creatorAuthority: marketAuthority,
      collateralMint: MINT,
    });
    assert.equal(canonical(mine), canonical(theirs), `direction ${direction} differs`);
  }
});
