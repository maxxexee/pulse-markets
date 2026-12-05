/**
 * Request parsing and response shaping for the wallet service.
 *
 * Nothing here touches a wallet: it turns a request into validated values and a
 * failure into the sentence the page shows, so the route bodies stay about the
 * thing they do.
 */
import { PublicKey } from '@solana/web3.js';
import { toBaseUnits } from '@pulse/pm-amm-tx';
import { ChainActionError } from './chain.ts';
import type { WalletConfig } from './config.ts';
import { WalletKeyError } from './crypto.ts';

const JSON_TYPE = 'application/json; charset=utf-8';
const MAX_BODY_CHARS = 4096;
const MAX_NAME_BYTES = 64;
const MAX_FIELD_CHARS = 2048;

export class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
  }
}

export function json(status: number, body: unknown, cors: Record<string, string>): Response {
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
export function corsHeaders(request: Request, config: WalletConfig): Record<string, string> | null {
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

export async function readBody(request: Request): Promise<Record<string, unknown>> {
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

export function address(value: unknown, field: string): PublicKey {
  if (typeof value !== 'string' || value === '') {
    throw new RequestError(400, `${field} is required`);
  }
  try {
    return new PublicKey(value);
  } catch {
    throw new RequestError(400, `${field} is not a Solana address`);
  }
}

export function wholeNumber(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RequestError(400, `${field} must be a whole number ${min} to ${max}`);
  }
  return value;
}

/**
 * A positive collateral amount in base units, with no policy limit.
 *
 * Decimals beyond the mint are refused rather than rounded, because rounding
 * would move an amount the caller did not ask for.
 */
export function collateralUnits(
  value: unknown,
  config: WalletConfig,
): { base: bigint; whole: number } {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RequestError(400, 'amount must be greater than zero');
  }
  const base = toBaseUnits(value, config.collateralDecimals);
  const normalized = Number(base) / 10 ** config.collateralDecimals;
  if (Math.abs(normalized - value) > 1e-9) {
    throw new RequestError(400, 'amount has more decimals than the collateral mint');
  }
  return { base, whole: normalized };
}

export function amount(value: unknown, config: WalletConfig): { base: bigint; whole: number } {
  const parsed = collateralUnits(value, config);
  if (parsed.base > config.maxStakeBaseUnits) {
    throw new RequestError(400, 'amount is above the single-stake limit');
  }
  return parsed;
}

export function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RequestError(400, `${field} is required`);
  }
  if (value.length > MAX_FIELD_CHARS) throw new RequestError(413, `${field} is too long`);
  return value;
}

export function vaultName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RequestError(400, 'name is required');
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_NAME_BYTES) {
    throw new RequestError(400, `name must be at most ${MAX_NAME_BYTES} bytes`);
  }
  return value;
}

export function failure(error: unknown, cors: Record<string, string>): Response {
  if (error instanceof RequestError) return json(error.status, { error: error.message }, cors);
  if (error instanceof ChainActionError) return json(502, { error: error.message }, cors);
  if (error instanceof WalletKeyError) return json(500, { error: 'wallet key unavailable' }, cors);
  console.error('wallet request failed', error instanceof Error ? error.message : error);
  return json(500, { error: 'internal' }, cors);
}
