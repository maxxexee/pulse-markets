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
import type { PerpDesk } from './perp.ts';
import type { StakeRecord, StakeView, StoredWallet } from './store.ts';
import type { WalletSessions } from './wallet-auth.ts';

/** The store surface the routes need. WalletStore satisfies it. */
export interface WalletAccounts {
  get(accountId: string): Promise<StoredWallet | null>;
  provision(accountId: string): Promise<StoredWallet>;
  claimFunding(accountId: string): Promise<boolean>;
  finishFunding(accountId: string, funded: boolean): Promise<void>;
  recordStake(record: StakeRecord): Promise<void>;
  hasStake(signature: string): Promise<boolean>;
  publicStakes(vault: string, limit: number): Promise<readonly StakeView[]>;
  agentStakes(limit: number): Promise<readonly StakeView[]>;
}

export interface HandlerDeps {
  readonly verify: VerifyToken;
  readonly store: WalletAccounts;
  readonly chain: Chain;
  readonly config: WalletConfig;
  readonly sessions: WalletSessions;
  /** Absent on deploys that have not enabled the attention perp. */
  readonly perp?: PerpDesk;
  /** Absent when no desk key is configured; margin is then not available. */
  readonly vault?: import('./vault.ts').SolanaVault;
}

const MIN_COMMIT_SECS = 60;
const MAX_COMMIT_SECS = 7 * 86_400;
const MIN_MARKET_SECS = 3600;
const MAX_MIN_TOTAL = 1_000_000;
const MAX_LP_BPS = 10_000;
export const PUBLIC_BOOK_LIMIT = 20;

/** Wallet sign-in issues an account id of this shape, with the address after it. */
const SELF_PREFIX = 'solana:';

export function isSelfCustody(userId: string): boolean {
  return userId.startsWith(SELF_PREFIX) && userId.length > SELF_PREFIX.length;
}

/** The address the signed-in wallet proved it owns. */
export function selfAddress(userId: string): PublicKey {
  if (!isSelfCustody(userId)) throw new RequestError(400, 'this is not a wallet account');
  try {
    return new PublicKey(userId.slice(SELF_PREFIX.length));
  } catch {
    throw new RequestError(401, 'the wallet address in this session is invalid');
  }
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
  if (isSelfCustody(userId)) {
    if (deps.chain.prepareClaim === undefined) {
      throw new RequestError(501, 'self-custody is not available on this deploy');
    }
    try {
      const prepared = await deps.chain.prepareClaim(selfAddress(userId), vaultAddress);
      return json(200, { vault: vaultAddress.toBase58(), ...prepared, mode: 'self' }, cors);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'the claim could not be prepared';
      throw new RequestError(502, detail);
    }
  }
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
  if (isSelfCustody(userId)) {
    if (deps.chain.prepareRedeem === undefined) {
      throw new RequestError(501, 'self-custody is not available on this deploy');
    }
    const owner = selfAddress(userId);
    const held = await deps.chain.tokenBalances(owner, marketAddress);
    const winning = market.winningSide === 1 ? held.yes : held.no;
    if (!(winning > 0)) {
      throw new RequestError(409, 'this wallet holds no tokens on the winning side to redeem');
    }
    try {
      const prepared = await deps.chain.prepareRedeem(owner, marketAddress);
      return json(200, { market: marketAddress.toBase58(), ...prepared, mode: 'self' }, cors);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'the redemption could not be prepared';
      throw new RequestError(502, detail);
    }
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
  if (isSelfCustody(userId)) {
    throw new RequestError(
      409,
      'this wallet is self-custody; send USDC from the wallet you signed in with',
    );
  }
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
      mode: 'custodial',
      custodial: true,
    },
    cors,
  );
}

/**
 * The wallet the browser proved it owns, read from chain.
 *
 * No key is provisioned and no demo funds are sent. The old custodial wallet is
 * reported separately when it still holds the demo USDC, so the page can offer
 * to move it instead of hiding the balance.
 */
export async function selfWalletView(
  deps: HandlerDeps,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const owner = selfAddress(userId);
  const balances = await deps.chain.balances(owner);
  const stored = await deps.store.get(userId);
  let legacy: { address: string; collateral: number } | null = null;
  if (stored !== null) {
    const old = await deps.chain.balances(new PublicKey(stored.address));
    if (old.collateral > 0) legacy = { address: stored.address, collateral: old.collateral };
  }
  return json(
    200,
    {
      address: owner.toBase58(),
      sol: balances.sol,
      collateral: balances.collateral,
      collateralMint: deps.config.collateralMint.toBase58(),
      collateralDecimals: deps.config.collateralDecimals,
      faucetUrl: deps.config.faucetUrl,
      funded: balances.sol > 0 || balances.collateral > 0,
      mode: 'self',
      custodial: false,
      legacy,
    },
    cors,
  );
}

/**
 * Moves the old demo wallet's USDC to the self-custody address.
 *
 * This is the one time the service still signs for a wallet account: the funds
 * were sent to a service-held key before wallet sign-in became self-custody, and
 * the only destination is the address that signed in.
 */
export async function legacyWithdraw(
  deps: HandlerDeps,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const owner = selfAddress(userId);
  const stored = await deps.store.get(userId);
  if (stored === null) throw new RequestError(404, 'this account has no demo wallet');
  const held = await deps.chain.collateral(new PublicKey(stored.address));
  if (held <= 0n) throw new RequestError(409, 'the demo wallet is empty');
  let signature: string;
  try {
    signature = await deps.chain.withdraw(keypair(stored), owner, held);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'the transfer did not land';
    throw new RequestError(502, detail);
  }
  return json(
    200,
    {
      address: owner.toBase58(),
      amount: Number(held) / 10 ** deps.config.collateralDecimals,
      signature,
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
  const self = isSelfCustody(userId);
  const wallet = self ? null : await provision(deps, userId);
  const owner = self ? selfAddress(userId) : new PublicKey(wallet!.address);

  const vault = await chain.readVault(vaultAddress);
  if (vault === null) throw new RequestError(404, 'pulse not found');
  if (vault.collateralMint !== config.collateralMint.toBase58()) {
    throw new RequestError(409, 'this pulse uses another collateral mint');
  }
  if (vault.settled || vault.voided) throw new RequestError(409, 'this pulse is closed');
  if (nowSeconds() >= vault.commitEndTs) throw new RequestError(409, 'staking has closed');
  const balances = await chain.balances(owner);
  if (balances.collateral + 1e-9 < wager.whole) {
    throw new RequestError(409, shortOfBalance(balances.collateral, wager.whole));
  }

  if (self) {
    if (chain.prepareStake === undefined) {
      throw new RequestError(501, 'self-custody is not available on this deploy');
    }
    const prepared = await chain.prepareStake(owner, vaultAddress, side, wager.base);
    return json(200, { ...prepared, mode: 'self' }, cors);
  }

  const signature = await chain.stake(keypair(wallet!), vaultAddress, side, wager.base);
  await store
    .recordStake({
      vault: vaultAddress.toBase58(),
      address: owner.toBase58(),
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

/**
 * Records a self-custody stake after the browser wallet has sent it.
 *
 * The signature is checked against devnet first, so a client cannot write a
 * trade into the public book without a transaction that actually landed.
 */
export async function stakeConfirm(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  if (!isSelfCustody(userId)) {
    throw new RequestError(400, 'this route is for self-custody stakes');
  }
  const { config, chain, store } = deps;
  const body = await readBody(request);
  const vaultAddress = address(body.vault, 'vault');
  const side = body.side;
  if (side !== 'yes' && side !== 'no') throw new RequestError(400, 'side must be yes or no');
  const wager = amount(body.amount, config);
  const signature = text(body.signature, 'signature');
  const owner = selfAddress(userId);

  // A reconnecting page can confirm the same landed transaction twice. The
  // book insert is already idempotent; the agent's counter-trade must be too.
  if (await store.hasStake(signature)) {
    return json(200, { signature, agent: null, duplicate: true }, cors);
  }

  if (chain.confirmSignature === undefined) {
    throw new RequestError(501, 'confirmation is not available on this deploy');
  }
  if (!(await chain.confirmSignature(signature))) {
    throw new RequestError(409, 'that stake is not confirmed on devnet yet');
  }

  const vault = await chain.readVault(vaultAddress);
  if (vault === null) throw new RequestError(404, 'pulse not found');
  await store
    .recordStake({
      vault: vaultAddress.toBase58(),
      address: owner.toBase58(),
      role: 'trader',
      side,
      amountBase: wager.base,
      decimals: config.collateralDecimals,
      signature,
      note: '',
    })
    .catch((error: unknown) => console.error('recording a trade failed', error));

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
  if (isSelfCustody(userId)) {
    if (deps.chain.prepareCreate === undefined) {
      throw new RequestError(501, 'self-custody is not available on this deploy');
    }
    const prepared = await deps.chain.prepareCreate(selfAddress(userId), input);
    return json(200, { ...prepared, mode: 'self' }, cors);
  }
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
  const self = isSelfCustody(userId);
  const wallet = self ? null : await provision(deps, userId);
  const owner = self ? selfAddress(userId) : new PublicKey(wallet!.address);
  const vault = await chain.readVault(vaultAddress);
  if (vault === null) throw new RequestError(404, 'pulse not found');
  if (vault.authority !== owner.toBase58()) {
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

  if (self) {
    if (chain.prepareLaunch === undefined) {
      throw new RequestError(501, 'self-custody is not available on this deploy');
    }
    const prepared = await chain.prepareLaunch(owner, vaultAddress);
    return json(200, { ...prepared, mode: 'self' }, cors);
  }
  const launched = await chain.launch(keypair(wallet!), vaultAddress);
  return json(
    200,
    { signature: launched.signature, market: launched.market.toBase58() },
    cors,
  );
}
