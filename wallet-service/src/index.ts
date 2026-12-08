/**
 * The function entry point: one handler per request, no state beyond the pool.
 *
 * Configuration is read once at module load and a missing required value stops
 * the function from starting, rather than letting it serve requests it cannot
 * safely sign.
 */
import { Pool } from 'pg';
import { Keypair, PublicKey } from '@solana/web3.js';
import { anyOfVerifier, neonAuthVerifier, pulseSessionVerifier, sessionKey } from './auth.ts';
import { SolanaChain } from './chain.ts';
import { configFromEnv, ConfigError } from './config.ts';
import { parseKey, WalletKeyError } from './crypto.ts';
import { createHandler } from './handler.ts';
import { PerpLedger, perpConfigFromEnv, type MarginBinder } from './perp.ts';
import { ensureSchema, WalletStore } from './store.ts';
import { SolanaVault, vaultSettingsFromEnv } from './vault.ts';
import { WalletSignIn } from './wallet-auth.ts';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === '') throw new ConfigError(`${name} is required`);
  return value;
}

/** Base64 keeps the secret one line in an env file, with no quoting rules. */
function sponsorFrom(raw: string): Keypair {
  const secret = Buffer.from(raw.trim(), 'base64');
  if (secret.length !== 64) {
    throw new ConfigError('PULSE_SPONSOR_KEY must be 64 bytes of base64');
  }
  try {
    return Keypair.fromSecretKey(new Uint8Array(secret));
  } catch {
    throw new ConfigError('PULSE_SPONSOR_KEY is not a Solana secret key');
  }
}

function masterKey(): Buffer {
  try {
    return parseKey(required('PULSE_WALLET_KEY'));
  } catch (error) {
    if (error instanceof WalletKeyError) throw new ConfigError(error.message);
    throw error;
  }
}

const config = configFromEnv(process.env);
const pool = new Pool({ connectionString: required('DATABASE_URL'), max: 5 });
pool.on('error', (error) => console.error('wallet store connection error', error.message));
// Signing is the core of the service; the public trade book is not. A database
// that refuses DDL still serves stakes, with an empty book and a logged reason.
await ensureSchema(pool).catch((error: unknown) =>
  console.error('schema check failed; the public trade book may be empty', error),
);
const key = masterKey();
const store = new WalletStore(pool, key);

/**
 * A perp owner is always a wallet address. A custodial account can read its
 * margin, but only a self-custody sign-in can fund or withdraw it, because the
 * deposit and withdraw instructions require the owner's signature.
 */
async function perpOwner(userId: string): Promise<PublicKey> {
  if (userId.startsWith('solana:') && userId.length > 7) return new PublicKey(userId.slice(7));
  const wallet = await store.get(userId);
  if (wallet === null) throw new Error('sign in with a wallet to use the attention perp');
  return new PublicKey(wallet.address);
}

const vaultSettings = vaultSettingsFromEnv(process.env, config);
const vault = vaultSettings === null ? undefined : new SolanaVault(vaultSettings);
const margin: MarginBinder | undefined =
  vault === undefined
    ? undefined
    : {
        free: async (userId) => vault.free(await perpOwner(userId)),
        lock: async (userId, positionKey, amount) =>
          vault.lock(await perpOwner(userId), positionKey, amount),
        settle: async (userId, positionKey, pnl) =>
          vault.settle(await perpOwner(userId), positionKey, pnl),
      };
// No demo fallback: without a desk key the perp is off, not a ledger of IOUs.
const perp = margin === undefined ? undefined : new PerpLedger(pool, perpConfigFromEnv(process.env), margin);
const chain = new SolanaChain(config, sponsorFrom(required('PULSE_SPONSOR_KEY')));
const sessionSecret = sessionKey(key);
const sessions = new WalletSignIn({
  store,
  allowedOrigins: config.allowedOrigins,
  sessionKey: sessionSecret,
});
const verify = anyOfVerifier(
  neonAuthVerifier({
    jwksUrl: required('NEON_AUTH_JWKS_URL'),
    issuer: new URL(required('NEON_AUTH_BASE_URL')).origin,
  }),
  pulseSessionVerifier(sessionSecret),
);

export default createHandler({
  verify,
  store,
  chain,
  config,
  sessions,
  ...(perp === undefined ? {} : { perp }),
  ...(vault === undefined ? {} : { vault }),
});
