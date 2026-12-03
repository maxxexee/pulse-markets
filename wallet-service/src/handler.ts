import { Keypair, PublicKey } from '@solana/web3.js';
import { toBaseUnits } from '@pulse/pm-amm-tx';
import type { VerifyToken } from './auth.ts';
import type { Chain } from './chain.ts';
import { ChainActionError } from './chain.ts';
import type { WalletConfig } from './config.ts';
import { WalletKeyError } from './crypto.ts';
import type { StoredWallet } from './store.ts';

export interface WalletAccounts {
  get(accountId: string): Promise<StoredWallet | null>;
  provision(accountId: string): Promise<StoredWallet>;
  claimFunding(accountId: string): Promise<boolean>;
  finishFunding(accountId: string, funded: boolean): Promise<void>;
}

export interface HandlerDeps {
  readonly verify: VerifyToken;
  readonly store: WalletAccounts;
  readonly chain: Chain;
  readonly config: WalletConfig;
}

const JSON_TYPE = 'application/json; charset=utf-8';
const MAX_BODY_CHARS = 4096;
const MAX_NAME_BYTES = 64;
const MIN_COMMIT_SECS = 60;
const MAX_COMMIT_SECS = 7 * 86_400;
const MIN_MARKET_SECS = 3600;
const MAX_MIN_TOTAL = 1_000_000;
const MAX_LP_BPS = 10_000;

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
  }
}

function json(status: number, body: unknown, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...cors },
  });
}

/**
 * CORS for the static site only.
 *
 * The page lives on another origin, so the response has to name it. An origin
 * outside the list gets no header and a 403, which keeps the endpoint from
 * becoming a signing service for any site that finds the URL.
 */
function corsHeaders(request: Request, config: WalletConfig): Record<string, string> | null {
  const origin = request.headers.get('origin');
  if (origin === null) return { vary: 'origin' };
  if (!config.allowedOrigins.includes(origin)) return null;
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '600',
    vary: 'origin',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) throw new RequestError(413, 'request body is too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RequestError(400, 'body is not JSON');
  }
  if (!isRecord(parsed)) throw new RequestError(400, 'body must be an object');
  return parsed;
}

function address(value: unknown, field: string): PublicKey {
  if (typeof value !== 'string' || value === '') {
    throw new RequestError(400, `${field} is required`);
  }
  try {
    return new PublicKey(value);
  } catch {
    throw new RequestError(400, `${field} is not a Solana address`);
  }
}

function wholeNumber(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RequestError(400, `${field} must be a whole number ${min} to ${max}`);
  }
  return value;
}

function amount(value: unknown, config: WalletConfig): { base: bigint; whole: number } {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RequestError(400, 'amount must be greater than zero');
  }
  const base = toBaseUnits(value, config.collateralDecimals);
  if (base > config.maxStakeBaseUnits) {
    throw new RequestError(400, 'amount is above the single-stake limit');
  }
  const normalized = Number(base) / 10 ** config.collateralDecimals;
  if (Math.abs(normalized - value) > 1e-9) {
    throw new RequestError(400, 'amount has more decimals than the collateral mint');
  }
  return { base, whole: normalized };
}

function vaultName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RequestError(400, 'name is required');
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_NAME_BYTES) {
    throw new RequestError(400, `name must be at most ${MAX_NAME_BYTES} bytes`);
  }
  return value;
}

/** The user's key, decrypted for the length of one send. */
function keypair(wallet: StoredWallet): Keypair {
  try {
    return Keypair.fromSecretKey(wallet.secretKey);
  } catch {
    throw new Error('stored wallet is not a Solana secret key');
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Collateral base units as a plain amount for a sentence. */
function collateralAmount(base: bigint, decimals: number): string {
  return (Number(base) / 10 ** decimals).toFixed(2);
}

/** The stake the wallet cannot cover, named without a program log. */
function shortOfBalance(held: number, needed: number): string {
  return (
    `your devnet wallet holds ${held.toFixed(2)} test dollars and this stake is ` +
    `${needed.toFixed(2)}; open the wallet to top it up, then try again`
  );
}

/** The launch the vault cannot pay for, with the shortfall named. */
function shortOfMinimum(total: bigint, minimum: bigint, decimals: number): string {
  const staked = collateralAmount(total, decimals);
  const needs = collateralAmount(minimum, decimals);
  return `this pulse cannot open trading: ${staked} is staked and a pulse needs ${needs}`;
}

/**
 * The wallet service's HTTP surface.
 *
 * Every route authenticates first, then acts for the account in the token. No
 * route takes a transaction, an instruction or a signing key from the caller:
 * the client names an intent and the service builds and signs it.
 */
export function createHandler(deps: HandlerDeps): { fetch(request: Request): Promise<Response> } {
  const { verify, store, chain, config } = deps;

  const account = async (request: Request): Promise<string> => {
    const userId = await verify(request.headers.get('authorization'));
    if (userId === null) throw new RequestError(401, 'sign in first');
    return userId;
  };

  const provision = async (userId: string): Promise<StoredWallet> =>
    (await store.get(userId)) ?? store.provision(userId);

  const walletView = async (
    userId: string,
    wallet: StoredWallet,
    cors: Record<string, string>,
  ): Promise<Response> => {
    if (await store.claimFunding(userId)) {
      try {
        const state = await chain.fund(new PublicKey(wallet.address));
        await store.finishFunding(userId, state.sol && state.tokens);
      } catch (error) {
        await store.finishFunding(userId, false);
        console.error('funding a new wallet failed', error instanceof Error ? error.message : error);
      }
    }
    const balances = await chain.balances(new PublicKey(wallet.address));
    const current = (await store.get(userId)) ?? wallet;
    return json(
      200,
      {
        address: current.address,
        sol: balances.sol,
        collateral: balances.collateral,
        funded: current.fundedAt !== null,
      },
      cors,
    );
  };

  const stake = async (
    request: Request,
    userId: string,
    cors: Record<string, string>,
  ): Promise<Response> => {
    const body = await readBody(request);
    const vaultAddress = address(body.vault, 'vault');
    const side = body.side;
    if (side !== 'yes' && side !== 'no') throw new RequestError(400, 'side must be yes or no');
    const wager = amount(body.amount, config);
    const wallet = await provision(userId);

    const vault = await chain.readVault(vaultAddress);
    if (vault === null) throw new RequestError(404, 'pulse not found');
    if (vault.collateralMint !== config.collateralMint.toBase58()) {
      throw new RequestError(409, 'this pulse uses another collateral mint');
    }
    if (vault.settled || vault.voided) throw new RequestError(409, 'this pulse is closed');
    if (nowSeconds() >= vault.commitEndTs) throw new RequestError(409, 'staking has closed');
    const balances = await chain.balances(new PublicKey(wallet.address));
    if (balances.collateral + 1e-9 < wager.whole) {
      throw new RequestError(409, shortOfBalance(balances.collateral, wager.whole));
    }

    const signature = await chain.stake(keypair(wallet), vaultAddress, side, wager.base);
    return json(200, { signature }, cors);
  };

  const openPulse = async (
    request: Request,
    userId: string,
    cors: Record<string, string>,
  ): Promise<Response> => {
    const body = await readBody(request);
    const input = {
      name: vaultName(body.name),
      commitSecs: wholeNumber(body.commitSecs, 'commitSecs', MIN_COMMIT_SECS, MAX_COMMIT_SECS),
      marketSecs: wholeNumber(body.marketSecs, 'marketSecs', MIN_MARKET_SECS, Number.MAX_SAFE_INTEGER),
      minTotal: wholeNumber(body.minTotal ?? 0, 'minTotal', 0, MAX_MIN_TOTAL),
      lpBps: wholeNumber(body.lpBps ?? 5000, 'lpBps', 0, MAX_LP_BPS),
    };
    const wallet = await provision(userId);
    const opened = await chain.create(keypair(wallet), input);
    return json(
      200,
      { vault: opened.vault.toBase58(), vaultId: opened.vaultId.toString(), signature: opened.signature },
      cors,
    );
  };

  const launch = async (
    request: Request,
    userId: string,
    cors: Record<string, string>,
  ): Promise<Response> => {
    const body = await readBody(request);
    const vaultAddress = address(body.vault, 'vault');
    const wallet = await provision(userId);
    const vault = await chain.readVault(vaultAddress);
    if (vault === null) throw new RequestError(404, 'pulse not found');
    if (vault.authority !== wallet.address) {
      throw new RequestError(403, 'only the account that opened this pulse can open trading');
    }
    if (vault.launched) throw new RequestError(409, 'trading is already open for this pulse');
    if (nowSeconds() < vault.commitEndTs) {
      throw new RequestError(409, 'the stake window is still open; trading opens when it closes');
    }
    const total = BigInt(vault.yesTotal) + BigInt(vault.noTotal);
    const minimum = BigInt(vault.minTotal);
    if (total < minimum) {
      throw new RequestError(
        409,
        shortOfMinimum(total, minimum, config.collateralDecimals),
      );
    }

    const launched = await chain.launch(keypair(wallet), vaultAddress);
    return json(
      200,
      { signature: launched.signature, market: launched.market.toBase58() },
      cors,
    );
  };

  return {
    async fetch(request: Request): Promise<Response> {
      const cors = corsHeaders(request, config);
      if (cors === null) return json(403, { error: 'origin' }, { vary: 'origin' });
      const path = new URL(request.url).pathname.replace(/\/+$/, '');

      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: cors });
      }

      try {
        if (request.method !== 'GET' && request.method !== 'POST') {
          return json(405, { error: 'method' }, cors);
        }
        if (request.method === 'GET' && path === '/health') {
          return json(200, { ok: true }, cors);
        }
        if (request.method === 'GET' && (path === '/wallet' || path === '')) {
          const userId = await account(request);
          return await walletView(userId, await provision(userId), cors);
        }
        if (request.method === 'POST' && path === '/wallet/stake') {
          return await stake(request, await account(request), cors);
        }
        if (request.method === 'POST' && path === '/wallet/pulse') {
          return await openPulse(request, await account(request), cors);
        }
        if (request.method === 'POST' && path === '/wallet/launch') {
          return await launch(request, await account(request), cors);
        }
        return json(404, { error: 'not-found' }, cors);
      } catch (error) {
        return failure(error, cors);
      }
    },
  };
}

function failure(error: unknown, cors: Record<string, string>): Response {
  if (error instanceof RequestError) return json(error.status, { error: error.message }, cors);
  if (error instanceof ChainActionError) return json(502, { error: error.message }, cors);
  if (error instanceof WalletKeyError) return json(500, { error: 'wallet key unavailable' }, cors);
  console.error('wallet request failed', error instanceof Error ? error.message : error);
  return json(500, { error: 'internal' }, cors);
}
