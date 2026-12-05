/**
 * The wallet service's routes.
 *
 * Every route acts for the account in the token. No route takes a transaction,
 * an instruction or a signing key from the caller: the client names an intent
 * and the service builds and signs it.
 */
import { Keypair, PublicKey } from '@solana/web3.js';
import { AGENT_ACCOUNT_ID, counterStake, type AgentDeps } from './agent.ts';
import type { VerifyToken } from './auth.ts';
import type { Chain } from './chain.ts';
import type { WalletConfig } from './config.ts';
import {
  address,
  amount,
  collateralUnits,
  json,
  readBody,
  RequestError,
  text,
  vaultName,
  wholeNumber,
} from './http.ts';
import type { StakeRecord, StakeView, StoredWallet } from './store.ts';
import type { WalletSessions } from './wallet-auth.ts';

/** The store surface the routes need. WalletStore satisfies it. */
export interface WalletAccounts {
  get(accountId: string): Promise<StoredWallet | null>;
  provision(accountId: string): Promise<StoredWallet>;
  claimFunding(accountId: string): Promise<boolean>;
  finishFunding(accountId: string, funded: boolean): Promise<void>;
  recordStake(record: StakeRecord): Promise<void>;
  publicStakes(vault: string, limit: number): Promise<readonly StakeView[]>;
  agentStakes(limit: number): Promise<readonly StakeView[]>;
}

export interface HandlerDeps {
  readonly verify: VerifyToken;
  readonly store: WalletAccounts;
  readonly chain: Chain;
  readonly config: WalletConfig;
  readonly sessions: WalletSessions;
}

const MIN_COMMIT_SECS = 60;
const MAX_COMMIT_SECS = 7 * 86_400;
const MIN_MARKET_SECS = 3600;
const MAX_MIN_TOTAL = 1_000_000;
const MAX_LP_BPS = 10_000;
export const PUBLIC_BOOK_LIMIT = 20;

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
    `your devnet wallet holds ${held.toFixed(2)} USDC and this stake is ` +
    `${needed.toFixed(2)}; send USDC to it, then try again`
  );
}

/** The launch the vault cannot pay for, with the shortfall named. */
function shortOfMinimum(total: bigint, minimum: bigint, decimals: number): string {
  const staked = collateralAmount(total, decimals);
  const needs = collateralAmount(minimum, decimals);
  return `this pulse cannot open trading: ${staked} is staked and a pulse needs ${needs}`;
}

export async function account(deps: HandlerDeps, request: Request): Promise<string> {
  const userId = await deps.verify(request.headers.get('authorization'));
  if (userId === null) throw new RequestError(401, 'sign in first');
  return userId;
}

/** Issues the message a wallet signs. No session exists until it is redeemed. */
export async function signInChallenge(
  deps: HandlerDeps,
  request: Request,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await readBody(request);
  const wallet = address(body.address, 'address');
  const origin = request.headers.get('origin') ?? deps.config.allowedOrigins[0] ?? '';
  return json(200, await deps.sessions.challenge(wallet, origin), cors);
}

/** Trades a signed challenge for a session every other route accepts. */
export async function signIn(
  deps: HandlerDeps,
  request: Request,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await readBody(request);
  const session = await deps.sessions.redeem(
    text(body.message, 'message'),
    text(body.signature, 'signature'),
  );
  return json(200, session, cors);
}

export async function provision(deps: HandlerDeps, userId: string): Promise<StoredWallet> {
  return (await deps.store.get(userId)) ?? deps.store.provision(userId);
}

/** Tops the wallet up once. Safe to call on every request. */
export async function ensureFunded(
  deps: HandlerDeps,
  accountId: string,
  wallet: StoredWallet,
): Promise<void> {
  if (!(await deps.store.claimFunding(accountId))) return;
  try {
    const state = await deps.chain.fund(new PublicKey(wallet.address));
    await deps.store.finishFunding(accountId, state.sol && state.tokens);
  } catch (error) {
    await deps.store.finishFunding(accountId, false);
    console.error('funding a new wallet failed', error instanceof Error ? error.message : error);
  }
}

/** The agent's dependencies, bound to the same store and chain as the routes. */
export function agentDeps(deps: HandlerDeps): AgentDeps {
  return {
    chain: deps.chain,
    store: deps.store,
    config: deps.config,
    ensureFunded: (accountId, wallet) => ensureFunded(deps, accountId, wallet),
  };
}

/**
 * Pays a settled vault position to the account that owns it.
 *
 * The page names the vault and the service signs for the account; it cannot
 * choose the recipient, the amount or the side. A vault that has not settled is
 * refused before a fee is spent, and the program is the judge of who won.
 */
export async function claim(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await readBody(request);
  const vaultAddress = address(body.vault, 'vault');
  const vault = await deps.chain.readVault(vaultAddress);
  if (vault === null) throw new RequestError(404, 'vault not found');
  if (!vault.settled) throw new RequestError(409, 'this pulse has not settled yet');
  const wallet = await provision(deps, userId);
  let signature: string;
  try {
    signature = await deps.chain.claim(keypair(wallet), vaultAddress);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'the claim did not land';
    throw new RequestError(502, detail);
  }
  return json(200, { vault: vaultAddress.toBase58(), signature }, cors);
}

/**
 * Redeems the account's tokens on a resolved market.
 *
 * The page names the market; the service signs for the account and the program
 * pays one USDC per winning token. An unresolved market, another mint or
 * a wallet with nothing on the winning side is refused before a fee is spent.
 */
export async function redeem(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await readBody(request);
  const marketAddress = address(body.market, 'market');
  const market = await deps.chain.readMarket(marketAddress);
  if (market === null) throw new RequestError(404, 'market not found');
  if (!market.resolved) throw new RequestError(409, 'this market has not resolved yet');
  if (market.collateralMint !== deps.config.collateralMint.toBase58()) {
    throw new RequestError(409, 'this market uses another collateral mint');
  }
  if (market.winningSide !== 1 && market.winningSide !== 2) {
    throw new RequestError(409, 'this market has no winning side to redeem');
  }
  const wallet = await provision(deps, userId);
  const held = await deps.chain.tokenBalances(new PublicKey(wallet.address), marketAddress);
  const winning = market.winningSide === 1 ? held.yes : held.no;
  if (!(winning > 0)) {
    throw new RequestError(409, 'this wallet holds no tokens on the winning side to redeem');
  }
  let signature: string;
  try {
    signature = await deps.chain.redeem(keypair(wallet), marketAddress);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'the redemption did not land';
    throw new RequestError(502, detail);
  }
  return json(200, { market: marketAddress.toBase58(), signature }, cors);
}

/**
 * Sends the account's free USDC to an address it names.
 *
 * The service signs for the account and can only move what that account holds.
 * The destination is the caller's choice because the funds are theirs; an
 * amount above the balance, or the wallet's own address, is refused before a
 * fee is spent.
 */
export async function withdraw(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await readBody(request);
  const destination = address(body.address, 'address');
  const wallet = await provision(deps, userId);
  const owner = new PublicKey(wallet.address);
  if (destination.equals(owner)) {
    throw new RequestError(409, 'that is this wallet; enter the address to send to');
  }
  const held = await deps.chain.collateral(owner);
  const send = collateralUnits(body.amount, deps.config);
  if (send.base > held) {
    const available = Number(held) / 10 ** deps.config.collateralDecimals;
    throw new RequestError(
      409,
      `your wallet holds ${available.toFixed(2)} USDC; lower the amount`,
    );
  }
  let signature: string;
  try {
    signature = await deps.chain.withdraw(keypair(wallet), destination, send.base);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'the withdrawal did not land';
    throw new RequestError(502, detail);
  }
  return json(
    200,
    { address: destination.toBase58(), amount: send.whole, signature },
    cors,
  );
}

export async function walletView(
  deps: HandlerDeps,
  userId: string,
  wallet: StoredWallet,
  cors: Record<string, string>,
): Promise<Response> {
  await ensureFunded(deps, userId, wallet);
  const balances = await deps.chain.balances(new PublicKey(wallet.address));
  const current = (await deps.store.get(userId)) ?? wallet;
  return json(
    200,
    {
      address: current.address,
      sol: balances.sol,
      collateral: balances.collateral,
      collateralMint: deps.config.collateralMint.toBase58(),
      collateralDecimals: deps.config.collateralDecimals,
      faucetUrl: deps.config.faucetUrl,
      funded: current.fundedAt !== null,
    },
    cors,
  );
}

export async function stake(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const { config, chain, store } = deps;
  const body = await readBody(request);
  const vaultAddress = address(body.vault, 'vault');
  const side = body.side;
  if (side !== 'yes' && side !== 'no') throw new RequestError(400, 'side must be yes or no');
  const wager = amount(body.amount, config);
  const wallet = await provision(deps, userId);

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
  await store
    .recordStake({
      vault: vaultAddress.toBase58(),
      address: wallet.address,
      role: 'trader',
      side,
      amountBase: wager.base,
      decimals: config.collateralDecimals,
      signature,
      note: '',
    })
    .catch((error: unknown) => console.error('recording a trade failed', error));

  // The agent reacts to the pool the stake just created, not to the totals
  // from before it. A failed read leaves the pre-stake totals, which still
  // make a truthful sentence about the price the agent is paying.
  const after = (await chain.readVault(vaultAddress).catch(() => null)) ?? vault;
  const agentTrade =
    userId === AGENT_ACCOUNT_ID
      ? null
      : await counterStake(agentDeps(deps), {
          vaultAddress: vaultAddress.toBase58(),
          userSide: side,
          vault: after,
        });
  return json(200, { signature, agent: agentTrade }, cors);
}

export async function openPulse(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await readBody(request);
  const input = {
    name: vaultName(body.name),
    commitSecs: wholeNumber(body.commitSecs, 'commitSecs', MIN_COMMIT_SECS, MAX_COMMIT_SECS),
    marketSecs: wholeNumber(
      body.marketSecs,
      'marketSecs',
      MIN_MARKET_SECS,
      Number.MAX_SAFE_INTEGER,
    ),
    minTotal: wholeNumber(body.minTotal ?? 0, 'minTotal', 0, MAX_MIN_TOTAL),
    lpBps: wholeNumber(body.lpBps ?? 5000, 'lpBps', 0, MAX_LP_BPS),
  };
  const wallet = await provision(deps, userId);
  const opened = await deps.chain.create(keypair(wallet), input);
  return json(
    200,
    {
      vault: opened.vault.toBase58(),
      vaultId: opened.vaultId.toString(),
      signature: opened.signature,
    },
    cors,
  );
}

export async function launch(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const { chain, config } = deps;
  const body = await readBody(request);
  const vaultAddress = address(body.vault, 'vault');
  const wallet = await provision(deps, userId);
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
    throw new RequestError(409, shortOfMinimum(total, minimum, config.collateralDecimals));
  }

  const launched = await chain.launch(keypair(wallet), vaultAddress);
  return json(
    200,
    { signature: launched.signature, market: launched.market.toBase58() },
    cors,
  );
}
