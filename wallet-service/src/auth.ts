import { hkdfSync } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

/**
 * Maps an Authorization header to an account id, or null.
 *
 * The function has a public URL, so this is the only thing standing between a
 * request and a user's wallet. Two token types are accepted: a Neon Auth token,
 * verified against the branch's own keys, and a PULSE session token minted after
 * a wallet signs a login challenge. Nothing about the caller is trusted before
 * one of them verifies.
 */
export type VerifyToken = (authorization: string | null) => Promise<string | null>;

export interface VerifierOptions {
  readonly jwksUrl: string;
  readonly issuer: string;
}

const BEARER = 'bearer ';
const SESSION_KEY_INFO = 'pulse-wallet-session-v1';

/** The token a wallet sign-in returns. Namespaced so it is never read as Neon's. */
export const SESSION_ISSUER = 'pulse-wallet';
export const SESSION_AUDIENCE = 'pulse-wallet-service';
export const SESSION_ALGORITHM = 'HS256';
export const SESSION_TTL_SECONDS = 24 * 60 * 60;

/** The part after "Bearer ", or null when the header is absent or malformed. */
export function bearerToken(authorization: string | null): string | null {
  if (authorization === null || !authorization.toLowerCase().startsWith(BEARER)) {
    return null;
  }
  const token = authorization.slice(BEARER.length).trim();
  return token === '' ? null : token;
}

export function neonAuthVerifier(options: VerifierOptions): VerifyToken {
  const jwks = createRemoteJWKSet(new URL(options.jwksUrl));
  return async (authorization) => {
    const token = bearerToken(authorization);
    if (token === null) return null;
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer: options.issuer });
      return typeof payload.sub === 'string' && payload.sub !== '' ? payload.sub : null;
    } catch {
      return null;
    }
  };
}

/**
 * Derives the session signing key from the master key that seals wallet secrets.
 *
 * One secret on the deploy instead of two. Rotating the master key makes stored
 * wallets unreadable anyway, and invalidating every session with it is correct.
 */
export function sessionKey(masterKey: Uint8Array): Uint8Array {
  return new Uint8Array(
    hkdfSync('sha256', masterKey, new Uint8Array(0), SESSION_KEY_INFO, 32),
  );
}

/** Accepts a session this service minted, and nothing else. */
export function pulseSessionVerifier(key: Uint8Array): VerifyToken {
  return async (authorization) => {
    const token = bearerToken(authorization);
    if (token === null) return null;
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: SESSION_ISSUER,
        audience: SESSION_AUDIENCE,
        algorithms: [SESSION_ALGORITHM],
      });
      return typeof payload.sub === 'string' && payload.sub.startsWith('solana:')
        ? payload.sub
        : null;
    } catch {
      return null;
    }
  };
}

/** Tries each verifier in turn; the first account id wins. */
export function anyOfVerifier(...verifiers: readonly VerifyToken[]): VerifyToken {
  return async (authorization) => {
    for (const verify of verifiers) {
      const accountId = await verify(authorization);
      if (accountId !== null) return accountId;
    }
    return null;
  };
}
