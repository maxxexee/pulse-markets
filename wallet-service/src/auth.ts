import { createRemoteJWKSet, jwtVerify } from 'jose';

/**
 * Maps an Authorization header to a Neon Auth account id, or null.
 *
 * The function has a public URL, so this is the only thing standing between a
 * request and a user's wallet. The issuer and the keys come from the branch's
 * own auth service; nothing about the caller is trusted before the token
 * verifies.
 */
export type VerifyToken = (authorization: string | null) => Promise<string | null>;

export interface VerifierOptions {
  readonly jwksUrl: string;
  readonly issuer: string;
}

const BEARER = 'bearer ';

export function neonAuthVerifier(options: VerifierOptions): VerifyToken {
  const jwks = createRemoteJWKSet(new URL(options.jwksUrl));
  return async (authorization) => {
    if (authorization === null || !authorization.toLowerCase().startsWith(BEARER)) {
      return null;
    }
    const token = authorization.slice(BEARER.length).trim();
    if (token === '') return null;
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer: options.issuer });
      return typeof payload.sub === 'string' && payload.sub !== '' ? payload.sub : null;
    } catch {
      return null;
    }
  };
}
