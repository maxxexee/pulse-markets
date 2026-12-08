/**
 * HTTP surface for the attention perp.
 *
 * The account is always the one in the token. The only market input the caller
 * supplies is the signed tape tick it relayed; the service verifies that tick
 * and the position's own entity before it prices anything.
 */

import { PublicKey } from '@solana/web3.js';
import { json, readBody, RequestError } from './http.ts';
import type { PerpDesk, PerpOpenInput, PerpSide, SweepTick } from './perp.ts';
import type { HandlerDeps } from './routes.ts';

/** One tick per entity the caller holds; the tape now publishes 25 names. */
const MAX_SWEEP_TICKS = 32;

function desk(deps: HandlerDeps): PerpDesk {
  if (deps.perp === undefined) {
    throw new RequestError(503, 'the attention perp is not enabled on this deploy');
  }
  return deps.perp;
}

function entity(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9-]+$/.test(value)) {
    throw new RequestError(400, 'entity is required');
  }
  return value;
}

function side(value: unknown): PerpSide {
  if (value === 'long' || value === 'short') return value;
  throw new RequestError(400, 'side must be long or short');
}

function numberIn(
  value: unknown,
  field: string,
  min: number,
  max: number,
  decimals: number,
): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new RequestError(400, `${field} must be between ${min} and ${max}`);
  }
  const scale = 10 ** decimals;
  return Math.round(parsed * scale) / scale;
}

function tickPrice(perp: PerpDesk, value: unknown, entityId: string): number {
  try {
    return perp.verifyTick(value, entityId).indexPrice;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'the tape tick was refused';
    const status = /signature|signed|publisher|unsigned/.test(message) ? 401 : 409;
    throw new RequestError(status, message);
  }
}

function openInput(body: Record<string, unknown>, perp: PerpDesk): PerpOpenInput {
  return {
    entityId: entity(body['entity']),
    side: side(body['side']),
    collateral: numberIn(body['collateral'], 'collateral', 1, perp.limits.maxCollateral, 2),
    leverage: numberIn(body['leverage'], 'leverage', 1, perp.limits.maxLeverage, 2),
  };
}

function sweepTicks(value: unknown): readonly SweepTick[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new RequestError(400, 'ticks are required');
  }
  if (value.length > MAX_SWEEP_TICKS) {
    throw new RequestError(400, `at most ${MAX_SWEEP_TICKS} ticks are swept at once`);
  }
  return value.map((entry) => {
    if (entry === null || typeof entry !== 'object') {
      throw new RequestError(400, 'each sweep entry needs an entity and a tape tick');
    }
    const row = entry as Record<string, unknown>;
    return { entityId: entity(row['entity']), tick: row['tape'] };
  });
}

/** A perp deposit or withdraw is signed by the owner's wallet, never by us. */
function selfAddress(userId: string): PublicKey {
  if (!userId.startsWith('solana:') || userId.length <= 7) {
    throw new RequestError(400, 'sign in with a wallet to fund or withdraw perp margin');
  }
  try {
    return new PublicKey(userId.slice(7));
  } catch {
    throw new RequestError(400, 'the signed-in wallet address is invalid');
  }
}

function refusal(error: unknown): never {
  if (error instanceof RequestError) throw error;
  const message = error instanceof Error ? error.message : 'the perp request was refused';
  throw new RequestError(409, message);
}

export async function perpAccount(
  deps: HandlerDeps,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  return json(200, await desk(deps).account(userId), cors);
}

export async function perpQuote(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const perp = desk(deps);
  const body = await readBody(request);
  const input = openInput(body, perp);
  try {
    return json(200, await perp.quote(userId, input, tickPrice(perp, body['tape'], input.entityId)), cors);
  } catch (error) {
    refusal(error);
  }
}

export async function perpOpen(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const perp = desk(deps);
  const body = await readBody(request);
  const input = openInput(body, perp);
  try {
    return json(200, await perp.open(userId, input, tickPrice(perp, body['tape'], input.entityId)), cors);
  } catch (error) {
    refusal(error);
  }
}

export async function perpClose(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const perp = desk(deps);
  const body = await readBody(request);
  const entityId = entity(body['entity']);
  const rawId = typeof body['positionId'] === 'number' ? body['positionId'] : Number(body['positionId']);
  if (!Number.isInteger(rawId) || rawId <= 0) {
    throw new RequestError(400, 'positionId is required');
  }
  try {
    return json(
      200,
      await perp.close(userId, rawId, entityId, tickPrice(perp, body['tape'], entityId)),
      cors,
    );
  } catch (error) {
    refusal(error);
  }
}

/**
 * Liquidates every position the relayed ticks put under maintenance margin.
 *
 * The caller cannot name a price or a position: it relays ticks, and the desk
 * decides what is liquidatable from them. An empty result is the normal answer
 * and means nothing crossed the line.
 */
export async function perpDeposit(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const vault = deps.vault;
  if (vault === undefined) throw new RequestError(503, 'perp margin is not enabled on this deploy');
  const owner = selfAddress(userId);
  const body = await readBody(request);
  const amount = numberIn(body['amount'], 'amount', 1, desk(deps).limits.maxCollateral, 2);
  try {
    return json(200, await vault.prepareDeposit(owner, amount), cors);
  } catch (error) {
    refusal(error);
  }
}

export async function perpWithdraw(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const vault = deps.vault;
  if (vault === undefined) throw new RequestError(503, 'perp margin is not enabled on this deploy');
  const owner = selfAddress(userId);
  const body = await readBody(request);
  const amount = numberIn(body['amount'], 'amount', 0.01, 100_000, 2);
  try {
    return json(200, await vault.prepareWithdraw(owner, amount), cors);
  } catch (error) {
    refusal(error);
  }
}

export async function perpSweep(
  deps: HandlerDeps,
  request: Request,
  userId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const perp = desk(deps);
  const body = await readBody(request);
  const ticks = sweepTicks(body['ticks']);
  try {
    return json(200, await perp.sweep(userId, ticks), cors);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    const message = error instanceof Error ? error.message : 'the sweep was refused';
    const status = /signature|signed|publisher|unsigned|another entity/.test(message) ? 401 : 409;
    throw new RequestError(status, message);
  }
}
