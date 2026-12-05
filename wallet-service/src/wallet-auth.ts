/**
 * Sign in with a Solana wallet.
 *
 * The page asks for a challenge, the wallet signs a message, and the service
 * trades that signature for a bearer session. The wallet proves an address; it
 * never signs a transaction here, and funds stay in the custodial devnet wallet
 * the service provisions for the account.
 *
 * A challenge is single use and short lived, and the message names the site and
 * the address, so a signature made for one login cannot be replayed into another.
 */
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519';
import { PublicKey } from '@solana/web3.js';
import { SignJWT } from 'jose';
import {
  SESSION_ALGORITHM,
  SESSION_AUDIENCE,
  SESSION_ISSUER,
  SESSION_TTL_SECONDS,
} from './auth.ts';
import { RequestError } from './http.ts';

const CHAIN_ID = 'solana:devnet';
const STATEMENT = 'Sign in to PULSE. This does not move funds.';
const CHALLENGE_TTL_MS = 5 * 60_000;
const CLOCK_SKEW_MS = 60_000;
const NONCE_BYTES = 16;
const SIGNATURE_BYTES = 64;
/** Base64 of exactly 64 bytes: 86 characters plus two padding characters. */
const SIGNATURE_SHAPE = /^[A-Za-z0-9+/]{86}={2}$/;
const MESSAGE_HEADER = 'wants you to sign in with your Solana account:';
const HEADER_SHAPE = /^(\S+) wants you to sign in with your Solana account:$/;
const MESSAGE_LINES = 10;

export interface SignInMessage {
  readonly domain: string;
  readonly address: string;
  readonly uri: string;
  readonly nonce: string;
  readonly issuedAt: string;
}

export interface Challenge {
  readonly message: string;
  readonly expiresAt: string;
}

/** The nonce table, as sign-in uses it. WalletStore satisfies it. */
export interface ChallengeStore {
  rememberChallenge(nonce: string, expiresAt: Date): Promise<void>;
  spendChallenge(nonce: string): Promise<boolean>;
}

export interface WalletSession {
  readonly token: string;
  readonly address: string;
  readonly expiresAt: string;
}

export interface WalletSessions {
  challenge(address: PublicKey, origin: string): Promise<Challenge>;
  redeem(message: string, signature: string): Promise<WalletSession>;
}

export interface WalletSignInOptions {
  readonly store: ChallengeStore;
  readonly allowedOrigins: readonly string[];
  readonly sessionKey: Uint8Array;
  readonly now?: () => number;
}

/** The account id a wallet session signs for. */
export function walletAccountId(address: string): string {
  return `solana:${address}`;
}

/** The exact bytes a wallet signs. Keep this in step with parseSignInMessage. */
export function signInMessage(input: SignInMessage): string {
  return [
    `${input.domain} ${MESSAGE_HEADER}`,
    input.address,
    '',
    STATEMENT,
    '',
    `URI: ${input.uri}`,
    'Version: 1',
    `Chain ID: ${CHAIN_ID}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt}`,
  ].join('\n');
}

/**
 * Reads the message back, or null when any part of it is not the shape this
 * service issues. The line count is fixed so nothing can be appended to a
 * message after it is signed.
 */
export function parseSignInMessage(text: string): SignInMessage | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length !== MESSAGE_LINES) return null;
  const header = HEADER_SHAPE.exec(lines[0] ?? '');
  if (header === null) return null;
  const address = lines[1] ?? '';
  if (address === '' || lines[2] !== '' || lines[3] !== STATEMENT || lines[4] !== '') {
    return null;
  }

  const fields = new Map<string, string>();
  for (const line of lines.slice(5)) {
    const split = line.indexOf(': ');
    if (split <= 0) return null;
    const name = line.slice(0, split);
    if (fields.has(name)) return null;
    fields.set(name, line.slice(split + 2));
  }

  const uri = fields.get('URI');
  const nonce = fields.get('Nonce');
  const issuedAt = fields.get('Issued At');
  if (
    fields.size !== 5 ||
    uri === undefined ||
    nonce === undefined ||
    issuedAt === undefined ||
    fields.get('Version') !== '1' ||
    fields.get('Chain ID') !== CHAIN_ID
  ) {
    return null;
  }
  return { domain: header[1] ?? '', address, uri, nonce, issuedAt };
}

/** True when the signature over the message belongs to the named address. */
export function verifyWalletSignature(input: {
  readonly message: string;
  readonly signature: string;
  readonly address: string;
}): boolean {
  if (!SIGNATURE_SHAPE.test(input.signature)) return false;
  const signature = new Uint8Array(Buffer.from(input.signature, 'base64'));
  if (signature.length !== SIGNATURE_BYTES) return false;
  let publicKey: PublicKey;
  try {
    publicKey = new PublicKey(input.address);
  } catch {
    return false;
  }
  try {
    return ed25519.verify(
      signature,
      new TextEncoder().encode(input.message),
      publicKey.toBytes(),
    );
  } catch {
    return false;
  }
}

async function issueSession(
  key: Uint8Array,
  address: string,
  nowMs: number,
): Promise<WalletSession> {
  const issuedAt = Math.floor(nowMs / 1000);
  const expiresAt = issuedAt + SESSION_TTL_SECONDS;
  const token = await new SignJWT({ address })
    .setProtectedHeader({ alg: SESSION_ALGORITHM })
    .setSubject(walletAccountId(address))
    .setIssuer(SESSION_ISSUER)
    .setAudience(SESSION_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(key);
  return { token, address, expiresAt: new Date(expiresAt * 1000).toISOString() };
}

export class WalletSignIn implements WalletSessions {
  private readonly store: ChallengeStore;
  private readonly allowedOrigins: readonly string[];
  private readonly sessionKey: Uint8Array;
  private readonly now: () => number;
  private readonly origin: string;

  constructor(options: WalletSignInOptions) {
    const origin = options.allowedOrigins[0];
    if (origin === undefined) {
      throw new Error('wallet sign-in needs at least one allowed origin');
    }
    this.store = options.store;
    this.allowedOrigins = options.allowedOrigins;
    this.sessionKey = options.sessionKey;
    this.now = options.now ?? Date.now;
    this.origin = origin;
  }

  /** Issues one challenge for an address, naming the site the request came from. */
  async challenge(address: PublicKey, origin: string): Promise<Challenge> {
    const at = this.now();
    const site = this.allowedOrigins.includes(origin) ? origin : this.origin;
    const nonce = randomBytes(NONCE_BYTES).toString('base64url');
    const expiresAt = new Date(at + CHALLENGE_TTL_MS);
    const message = signInMessage({
      domain: new URL(site).host,
      address: address.toBase58(),
      uri: `${site}/signup.html`,
      nonce,
      issuedAt: new Date(at).toISOString(),
    });
    await this.store.rememberChallenge(nonce, expiresAt);
    return { message, expiresAt: expiresAt.toISOString() };
  }

  /** Trades a signed challenge for a session, spending the nonce exactly once. */
  async redeem(message: string, signature: string): Promise<WalletSession> {
    const parsed = parseSignInMessage(message);
    if (parsed === null) {
      throw new RequestError(400, 'the sign-in message is not one this service issues');
    }
    this.checkOrigin(parsed);
    this.checkFreshness(parsed.issuedAt);
    if (!verifyWalletSignature({ message, signature, address: parsed.address })) {
      throw new RequestError(401, 'the signature does not match the address');
    }
    if (!(await this.store.spendChallenge(parsed.nonce))) {
      throw new RequestError(401, 'this sign-in challenge was already used or has expired');
    }
    // Canonical form, so one key can never name two accounts.
    const address = new PublicKey(parsed.address).toBase58();
    return await issueSession(this.sessionKey, address, this.now());
  }

  private checkOrigin(input: SignInMessage): void {
    let origin: string;
    try {
      origin = new URL(input.uri).origin;
    } catch {
      throw new RequestError(400, 'the sign-in message has no valid URI');
    }
    if (!this.allowedOrigins.includes(origin) || input.domain !== new URL(origin).host) {
      throw new RequestError(400, 'the sign-in message names another site');
    }
  }

  private checkFreshness(issuedAt: string): void {
    const issued = Date.parse(issuedAt);
    if (Number.isNaN(issued)) {
      throw new RequestError(400, 'the sign-in message has no valid issue time');
    }
    const age = this.now() - issued;
    if (age > CHALLENGE_TTL_MS + CLOCK_SKEW_MS) {
      throw new RequestError(401, 'this sign-in challenge has expired');
    }
    if (age < -CLOCK_SKEW_MS) {
      throw new RequestError(401, 'this sign-in challenge is dated in the future');
    }
  }
}
