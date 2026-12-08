/**
 * Public-cluster proof for pulse-vault.
 *
 * Runs the money path against an already initialized vault: open the margin
 * ledger, deposit, lock, settle a loss, withdraw. It never creates a mint and
 * never initializes the config, so it can only move the collateral the vault
 * was initialized with. The local smoke script covers the create-from-nothing
 * case; this one covers a real cluster and a real token.
 *
 * Environment:
 *   PULSE_COLLATERAL_MINT          required
 *   PULSE_TRADER_KEYPAIR           required, the wallet that signs deposit and
 *                                  withdraw
 *   PULSE_VAULT_AUTHORITY_KEY      base64 desk secret key, or
 *   PULSE_VAULT_AUTHORITY_KEYPAIR  path to the desk keypair
 *   PULSE_RPC_URL                  default https://api.devnet.solana.com
 *
 * The trader must hold the deposit in collateral and a little SOL for fees.
 * The vault is refused when the trader already carries margin, so the receipt
 * math below stays exact.
 */

import { readFileSync } from 'node:fs';
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountInstruction,
  getAccount,
  type Account,
} from '@solana/spl-token';
import {
  decodeConfig,
  decodeMargin,
  depositIx,
  lockIx,
  marginAddress,
  openMarginIx,
  ownerTokenAddress,
  settleIx,
  vaultConfigAddress,
  vaultTokenAddress,
  withdrawIx,
} from '@pulse/vault-tx';

const DEFAULT_RPC = 'https://api.devnet.solana.com';
const USDC = 1_000_000n;
// The Circle devnet faucet dispenses 10 USDC per address per day, so the proof
// uses the full amount rather than asking for 100 it cannot fund.
const DEPOSIT = 10n * USDC;
const LOCK = 6n * USDC;
const LOSS = 1n * USDC;
const WITHDRAW = 9n * USDC;

interface ProofContext {
  readonly connection: Connection;
  readonly mint: PublicKey;
  readonly trader: Keypair;
  readonly desk: Keypair;
}

interface TokenState {
  readonly address: PublicKey;
  readonly account: Account;
  readonly signature: string | null;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  assert(value !== undefined && value !== '', `${name} is required`);
  return value;
}

function keypairFromFile(path: string): Keypair {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as number[];
  assert(raw.length === 64, `${path} is not a 64-byte secret key`);
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function deskKeypair(env: NodeJS.ProcessEnv): Keypair {
  const encoded = env.PULSE_VAULT_AUTHORITY_KEY?.trim();
  if (encoded !== undefined && encoded !== '') {
    const bytes = Buffer.from(encoded, 'base64');
    assert(bytes.length === 64, 'PULSE_VAULT_AUTHORITY_KEY must be 64 bytes of base64');
    return Keypair.fromSecretKey(new Uint8Array(bytes));
  }
  return keypairFromFile(required(env, 'PULSE_VAULT_AUTHORITY_KEYPAIR'));
}

function contextFromEnv(env: NodeJS.ProcessEnv): ProofContext {
  return {
    connection: new Connection(env.PULSE_RPC_URL?.trim() || DEFAULT_RPC, 'confirmed'),
    mint: new PublicKey(required(env, 'PULSE_COLLATERAL_MINT')),
    trader: keypairFromFile(required(env, 'PULSE_TRADER_KEYPAIR')),
    desk: deskKeypair(env),
  };
}

async function send(
  connection: Connection,
  instructions: readonly TransactionInstruction[],
  payer: Keypair,
): Promise<string> {
  const transaction = new Transaction().add(...instructions);
  transaction.feePayer = payer.publicKey;
  const latest = await connection.getLatestBlockhash('confirmed');
  transaction.recentBlockhash = latest.blockhash;
  transaction.sign(payer);
  const signature = await connection.sendRawTransaction(transaction.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
  });
  const confirmation = await connection.confirmTransaction(
    {
      signature,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    },
    'confirmed',
  );
  if (confirmation.value.err !== null) {
    throw new Error(`transaction failed: ${JSON.stringify(confirmation.value.err)}`);
  }
  return signature;
}

async function readMargin(connection: Connection, owner: PublicKey) {
  const info = await connection.getAccountInfo(marginAddress(owner), 'confirmed');
  assert(info !== null, 'the margin ledger is missing');
  return decodeMargin(info.data);
}

async function requireConfig(connection: Connection, mint: PublicKey): Promise<void> {
  const info = await connection.getAccountInfo(vaultConfigAddress(), 'confirmed');
  assert(info !== null, 'the vault config is not initialized on this cluster');
  const config = decodeConfig(info.data);
  assert(config.mint === mint.toBase58(), `the vault holds ${config.mint}, not ${mint.toBase58()}`);
  assert(config.paused === false, 'the vault is paused');
}

async function ensureMargin(connection: Connection, trader: Keypair): Promise<string | null> {
  const existing = await connection.getAccountInfo(marginAddress(trader.publicKey), 'confirmed');
  const signature =
    existing === null ? await send(connection, [openMarginIx(trader.publicKey)], trader) : null;
  const margin = await readMargin(connection, trader.publicKey);
  assert(
    margin.free === 0n && margin.locked === 0n,
    `trader already carries margin (free ${margin.free}, locked ${margin.locked}); use a fresh key`,
  );
  return signature;
}

async function ensureToken(
  connection: Connection,
  trader: Keypair,
  mint: PublicKey,
): Promise<TokenState> {
  const address = ownerTokenAddress(trader.publicKey, mint);
  try {
    return { address, account: await getAccount(connection, address, 'confirmed'), signature: null };
  } catch {
    const signature = await send(
      connection,
      [createAssociatedTokenAccountInstruction(trader.publicKey, address, trader.publicKey, mint)],
      trader,
    );
    return { address, account: await getAccount(connection, address, 'confirmed'), signature };
  }
}

async function runMoneyPath(
  context: ProofContext,
  token: TokenState,
): Promise<Record<string, string>> {
  const { connection, mint, trader, desk } = context;
  const vaultBefore = await getAccount(connection, vaultTokenAddress(mint), 'confirmed');
  const key = BigInt(Date.now());
  const signatures: Record<string, string> = {};

  signatures.deposit = await send(
    connection,
    [depositIx({ owner: trader.publicKey, mint, amount: DEPOSIT })],
    trader,
  );
  signatures.lock = await send(
    connection,
    [lockIx({ authority: desk.publicKey, owner: trader.publicKey, key, amount: LOCK })],
    desk,
  );

  const afterLock = await readMargin(connection, trader.publicKey);
  assert(afterLock.free === DEPOSIT - LOCK, `free after lock: ${afterLock.free}`);
  assert(afterLock.locked === LOCK, `locked after lock: ${afterLock.locked}`);

  signatures.settle = await send(
    connection,
    [settleIx({ authority: desk.publicKey, owner: trader.publicKey, key, pnl: -LOSS, mint })],
    desk,
  );

  const afterSettle = await readMargin(connection, trader.publicKey);
  assert(afterSettle.free === DEPOSIT - LOSS, `free after settle: ${afterSettle.free}`);
  assert(afterSettle.locked === 0n, `locked after settle: ${afterSettle.locked}`);

  signatures.withdraw = await send(
    connection,
    [withdrawIx({ owner: trader.publicKey, mint, amount: WITHDRAW })],
    trader,
  );

  const ownerAfter = await getAccount(connection, token.address, 'confirmed');
  const vaultAfter = await getAccount(connection, vaultTokenAddress(mint), 'confirmed');
  assert(
    ownerAfter.amount === token.account.amount - LOSS,
    `owner balance after withdraw: ${ownerAfter.amount}`,
  );
  assert(
    vaultAfter.amount === vaultBefore.amount + LOSS,
    `vault balance after withdraw: ${vaultAfter.amount}`,
  );
  signatures.positionKey = key.toString();
  return signatures;
}

async function main(): Promise<void> {
  const context = contextFromEnv(process.env);
  await requireConfig(context.connection, context.mint);

  const signatures: Record<string, string> = {};
  const openMargin = await ensureMargin(context.connection, context.trader);
  if (openMargin !== null) signatures.openMargin = openMargin;

  const token = await ensureToken(context.connection, context.trader, context.mint);
  if (token.signature !== null) signatures.createToken = token.signature;
  if (token.account.amount < DEPOSIT) {
    throw new Error(
      `trader ${context.trader.publicKey.toBase58()} holds ${token.account.amount} base units, ` +
        `needs ${DEPOSIT}. Send devnet USDC from https://faucet.circle.com and rerun.`,
    );
  }

  Object.assign(signatures, await runMoneyPath(context, token));
  console.log('PASS devnet vault proof');
  console.log(
    JSON.stringify(
      {
        trader: context.trader.publicKey.toBase58(),
        authority: context.desk.publicKey.toBase58(),
        mint: context.mint.toBase58(),
        signatures,
      },
      null,
      2,
    ),
  );
}

await main();
