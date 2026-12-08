/**
 * End-to-end smoke test against a local validator.
 *
 * Run only after `solana-test-validator` is up and `pulse_vault.so` is deployed
 * at the program id in @pulse/vault-tx. It creates its own mint, desk, trader
 * and USDC, so it never touches an existing account or a public cluster.
 */

import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from '@solana/spl-token';
import {
  decodeMargin,
  depositIx,
  initializeIx,
  lockIx,
  marginAddress,
  openMarginIx,
  settleIx,
  vaultTokenAddress,
  withdrawIx,
} from '@pulse/vault-tx';

const RPC = process.env.PULSE_LOCAL_RPC ?? 'http://127.0.0.1:8899';
const USDC = 1_000_000n;

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function fund(connection: Connection, keys: readonly Keypair[]): Promise<void> {
  for (const key of keys) {
    const signature = await connection.requestAirdrop(key.publicKey, 5 * LAMPORTS_PER_SOL);
    const latest = await connection.getLatestBlockhash('confirmed');
    await connection.confirmTransaction({ signature, ...latest }, 'confirmed');
  }
}

async function send(
  connection: Connection,
  instructions: TransactionInstruction[],
  feePayer: Keypair,
  signers: Keypair[],
): Promise<string> {
  const transaction = new Transaction().add(...instructions);
  transaction.feePayer = feePayer.publicKey;
  const latest = await connection.getLatestBlockhash('confirmed');
  transaction.recentBlockhash = latest.blockhash;
  transaction.sign(...signers);
  const signature = await connection.sendRawTransaction(transaction.serialize(), {
    skipPreflight: false,
  });
  const confirmation = await connection.confirmTransaction({ signature, ...latest }, 'confirmed');
  if (confirmation.value.err !== null) {
    throw new Error(`transaction failed: ${JSON.stringify(confirmation.value.err)}`);
  }
  return signature;
}

async function readMargin(connection: Connection, owner: Keypair) {
  const account = await connection.getAccountInfo(marginAddress(owner.publicKey), 'confirmed');
  assert(account !== null, 'margin account missing');
  return decodeMargin(account.data);
}

async function main(): Promise<void> {
  const connection = new Connection(RPC, 'confirmed');
  const payer = Keypair.generate();
  const desk = Keypair.generate();
  const owner = Keypair.generate();
  await fund(connection, [payer, desk, owner]);

  const mint = await createMint(connection, payer, payer.publicKey, null, 6);
  const ownerToken = await getOrCreateAssociatedTokenAccount(
    connection,
    payer,
    mint,
    owner.publicKey,
  );
  await mintTo(connection, payer, mint, ownerToken.address, payer, 1000n * USDC);

  const signatures: Record<string, string> = {};
  signatures.initialize = await send(
    connection,
    [initializeIx({ payer: payer.publicKey, authority: desk.publicKey, mint })],
    payer,
    [payer, desk],
  );
  signatures.deposit = await send(
    connection,
    [
      openMarginIx(owner.publicKey),
      depositIx({ owner: owner.publicKey, mint, amount: 100n * USDC }),
    ],
    owner,
    [owner],
  );
  signatures.lock = await send(
    connection,
    [lockIx({ authority: desk.publicKey, owner: owner.publicKey, key: 1n, amount: 60n * USDC })],
    desk,
    [desk],
  );

  let margin = await readMargin(connection, owner);
  assert(margin.free === 40n * USDC, `free after lock: ${margin.free}`);
  assert(margin.locked === 60n * USDC, `locked after lock: ${margin.locked}`);

  signatures.settle = await send(
    connection,
    [
      settleIx({
        authority: desk.publicKey,
        owner: owner.publicKey,
        key: 1n,
        pnl: -10n * USDC,
        mint,
      }),
    ],
    desk,
    [desk],
  );

  margin = await readMargin(connection, owner);
  assert(margin.free === 90n * USDC, `free after settle: ${margin.free}`);
  assert(margin.locked === 0n, `locked after settle: ${margin.locked}`);

  signatures.withdraw = await send(
    connection,
    [withdrawIx({ owner: owner.publicKey, mint, amount: 90n * USDC })],
    owner,
    [owner],
  );

  const ownerBalance = await getAccount(connection, ownerToken.address, 'confirmed');
  const vaultBalance = await getAccount(connection, vaultTokenAddress(mint), 'confirmed');
  assert(ownerBalance.amount === 990n * USDC, `owner balance: ${ownerBalance.amount}`);
  assert(vaultBalance.amount === 10n * USDC, `vault balance: ${vaultBalance.amount}`);

  console.log('PASS vault smoke');
  console.log(JSON.stringify({ mint: mint.toBase58(), signatures }, null, 2));
}

await main();
