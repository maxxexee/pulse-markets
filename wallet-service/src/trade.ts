/**
 * Buying and selling on a live market.
 *
 * The vault flow stakes into a pot that settles once. A market, once launched,
 * is continuous: a wallet can buy YES or NO and sell it back at the AMM price,
 * so a position is never trapped until resolution. The service signs the swap
 * for the account in the token; it never takes a transaction from the caller.
 */
import { Keypair, PublicKey } from '@solana/web3.js';
import { toBaseUnits, type SwapDirection, type MarketRead } from '@pulse/pm-amm-tx';
import { address, amount, json, readBody, RequestError } from './http.ts';
import { isSelfCustody, provision, selfAddress, type HandlerDeps } from './routes.ts';

const DIRECTIONS: readonly SwapDirection[] = [
  'usdcToYes',
  'usdcToNo',
  'yesToUsdc',
  'noToUsdc',
  'yesToNo',
  'noToYes',
];

function direction(value: unknown): SwapDirection {
  if (typeof value !== 'string' || !DIRECTIONS.includes(value as SwapDirection)) {
    throw new RequestError(400, 'direction must be a swap direction');
  }
  return value as SwapDirection;
}

/** Zero means any fill; the page sends zero until a quote endpoint exists. */
function minOutput(value: unknown, decimals: number): bigint {
  if (value === undefined || value === null) return 0n;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RequestError(400, 'minOutput must be zero or more');
  }
  return toBaseUnits(value, decimals);
}

function buys(directionValue: SwapDirection): boolean {
  return directionValue.startsWith('usdcTo');
}

/** The account's YES and NO tokens for a market, so the page can offer a sell. */
export async function tokens(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const marketAddress = address(new URL(request.url).searchParams.get('market'), 'market');
  const market = await deps.chain.readMarket(marketAddress);
  if (market === null) throw new RequestError(404, 'market not found');
  const owner = isSelfCustody(userId)
    ? selfAddress(userId)
    : new PublicKey((await provision(deps, userId)).address);
  const balances = await deps.chain.tokenBalances(owner, marketAddress);
  return json(200, { market: marketAddress.toBase58(), ...balances }, cors);
}

/** The live market as the page reads it: no token, no signing. */
export async function marketView(
  deps: HandlerDeps,
  request: Request,
  cors: Record<string, string>,
): Promise<Response> {
  const marketAddress = address(new URL(request.url).searchParams.get('market'), 'market');
  const market = await deps.chain.readMarket(marketAddress);
  if (market === null) throw new RequestError(404, 'market not found');
  return json(200, market, cors);
}

export async function swap(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const { config, chain } = deps;
  const body = await readBody(request);
  const marketAddress = address(body.market, 'market');
  const swapDirection = direction(body.direction);
  const amountIn = amount(body.amount, config);
  const floor = minOutput(body.minOutput, config.collateralDecimals);
  const self = isSelfCustody(userId);
  const wallet = self ? null : await provision(deps, userId);
  const owner = self ? selfAddress(userId) : new PublicKey(wallet!.address);

  const market = await chain.readMarket(marketAddress);
  if (market === null) throw new RequestError(404, 'market not found');
  assertTradeable(market, config.collateralMint.toBase58());

  if (buys(swapDirection)) {
    const balances = await chain.balances(owner);
    if (balances.collateral + 1e-9 < amountIn.whole) {
      throw new RequestError(
        409,
        `your wallet holds ${balances.collateral.toFixed(2)} USDC and this buy is ` +
          `${amountIn.whole.toFixed(2)}; top it up and try again`,
      );
    }
  }

  if (self) {
    if (chain.prepareSwap === undefined) {
      throw new RequestError(501, 'self-custody is not available on this deploy');
    }
    const prepared = await chain.prepareSwap(
      owner,
      marketAddress,
      swapDirection,
      amountIn.base,
      floor,
    );
    return json(
      200,
      { ...prepared, direction: swapDirection, amount: amountIn.whole, mode: 'self' },
      cors,
    );
  }

  const signature = await chain.swap(
    Keypair.fromSecretKey(wallet!.secretKey),
    marketAddress,
    swapDirection,
    amountIn.base,
    floor,
  );
  return json(200, { signature, direction: swapDirection, amount: amountIn.whole }, cors);
}

function assertTradeable(market: MarketRead, collateralMint: string): void {
  if (market.collateralMint !== collateralMint) {
    throw new RequestError(409, 'this market uses another collateral mint');
  }
  if (market.resolved) throw new RequestError(409, 'this market has resolved');
  if (Math.floor(Date.now() / 1000) >= market.endTs) {
    throw new RequestError(409, 'this market has ended');
  }
}

