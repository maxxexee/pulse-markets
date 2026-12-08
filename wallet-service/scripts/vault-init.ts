/**
 * Initializes the public pulse-vault config.
 *
 * Run once after the program is deployed. The config PDA can be created only
 * once and the mint is fixed at that moment, so this script compares an
 * existing config instead of overwriting it, and exits non-zero on a mismatch.
 *
 * Environment:
 *   PULSE_COLLATERAL_MINT          required, the SPL mint the vault will hold
 *   PULSE_VAULT_AUTHORITY_KEY      base64 64-byte desk secret key
 *   PULSE_VAULT_AUTHORITY_KEYPAIR  path to the desk keypair, used when the
 *                                  base64 secret is not set
 *   PULSE_PAYER_KEYPAIR            path to the fee payer, default
 *                                  target/deploy/payer-keypair.json
 *   PULSE_RPC_URL                  default https://api.devnet.solana.com
 *
 * The desk key is the only key that can lock and settle margin. It is not the
 * payer and it is not the program upgrade authority.
 */

import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import {
  decodeConfig,
  initializeIx,
  vaultConfigAddress,
  vaultTokenAddress,
  VAULT_PROGRAM_ID,
} from '@pulse/vault-tx';

const DEFAULT_RPC = 'https://api.devnet.solana.com';
const DEFAULT_PAYER = 'target/deploy/payer-keypair.json';

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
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
  const path = env.PULSE_VAULT_AUTHORITY_KEYPAIR?.trim();
  assert(
    path !== undefined && path !== '',
    'set PULSE_VAULT_AUTHORITY_KEY or PULSE_VAULT_AUTHORITY_KEYPAIR',
  );
  return keypairFromFile(path);
}

async function send(
  connection: Connection,
  transaction: Transaction,
  signers: readonly Keypair[],
): Promise<string> {
  const latest = await connection.getLatestBlockhash('confirmed');
  transaction.recentBlockhash = latest.blockhash;
  transaction.sign(...signers);
  const signature = await connection.sendRawTransaction(transaction.serialize(), {
    skipPreflight: false,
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
    throw new Error(`initialize failed: ${JSON.stringify(confirmation.value.err)}`);
  }
  return signature;
}

async function main(): Promise<void> {
  const env = process.env;
  const rpc = env.PULSE_RPC_URL?.trim() || DEFAULT_RPC;
  const mintRaw = env.PULSE_COLLATERAL_MINT?.trim();
  assert(mintRaw !== undefined && mintRaw !== '', 'PULSE_COLLATERAL_MINT is required');
  const mint = new PublicKey(mintRaw);
  const payer = keypairFromFile(env.PULSE_PAYER_KEYPAIR?.trim() || DEFAULT_PAYER);
  const authority = deskKeypair(env);
  const connection = new Connection(rpc, 'confirmed');

  const configAddress = vaultConfigAddress();
  const vaultToken = vaultTokenAddress(mint);
  const base = {
    programId: VAULT_PROGRAM_ID,
    config: configAddress.toBase58(),
    vaultToken: vaultToken.toBase58(),
    mint: mint.toBase58(),
    authority: authority.publicKey.toBase58(),
    payer: payer.publicKey.toBase58(),
    rpc,
  };

  const existing = await connection.getAccountInfo(configAddress, 'confirmed');
  if (existing !== null) {
    const config = decodeConfig(existing.data);
    assert(config.mint === base.mint, `vault holds ${config.mint}, not ${base.mint}`);
    assert(
      config.authority === base.authority,
      `vault authority is ${config.authority}, not ${base.authority}`,
    );
    console.log('vault already initialized');
    console.log(JSON.stringify({ ...base, alreadyInitialized: true }, null, 2));
    return;
  }

  const instruction = initializeIx({
    payer: payer.publicKey,
    authority: authority.publicKey,
    mint,
  });
  const signature = await send(connection, new Transaction().add(instruction), [payer, authority]);

  const created = await connection.getAccountInfo(configAddress, 'confirmed');
  assert(created !== null, 'the config account is missing after initialize');
  const config = decodeConfig(created.data);
  assert(config.mint === base.mint, 'the stored mint does not match');
  assert(config.authority === base.authority, 'the stored authority does not match');
  const token = await connection.getTokenAccountBalance(vaultToken, 'confirmed');

  console.log('vault initialized');
  console.log(
    JSON.stringify(
      { ...base, signature, totalCredited: config.totalCredited.toString(), vaultAmount: token.value.amount },
      null,
      2,
    ),
  );
}

await main();
