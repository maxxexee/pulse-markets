import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ed25519 } from '@noble/curves/ed25519';
import { Keypair } from '@solana/web3.js';
import { pulseSessionVerifier, sessionKey } from '../src/auth.ts';
import { RequestError } from '../src/http.ts';
import {
  parseSignInMessage,
  signInMessage,
  WalletSignIn,
  type ChallengeStore,
} from '../src/wallet-auth.ts';

const ORIGIN = 'https://app.test';
const KEY = sessionKey(Buffer.alloc(32, 7));
const wallet = Keypair.generate();

class MemoryChallenges implements ChallengeStore {
  private readonly live = new Map<string, number>();

  async rememberChallenge(nonce: string, expiresAt: Date): Promise<void> {
    this.live.set(nonce, expiresAt.getTime());
  }

  async spendChallenge(nonce: string): Promise<boolean> {
    const expires = this.live.get(nonce);
    if (expires === undefined || expires < Date.now()) return false;
    this.live.delete(nonce);
    return true;
  }
}

function service(now?: () => number): WalletSignIn {
  return new WalletSignIn({
    store: new MemoryChallenges(),
    allowedOrigins: [ORIGIN],
    sessionKey: KEY,
    now: now ?? Date.now,
  });
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function redeem(signIn: WalletSignIn, message: string, signer: Keypair) {
  const signature = ed25519.sign(
    new TextEncoder().encode(message),
    signer.secretKey.slice(0, 32),
  );
  return signIn.redeem(message, base64(signature));
}

async function rejectsWith(request: Promise<unknown>, status: number): Promise<void> {
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof RequestError);
    assert.equal(error.status, status);
    return true;
  });
}

test('a challenge names the site and the address it is for', async () => {
  const challenge = await service().challenge(wallet.publicKey, ORIGIN);
  const parsed = parseSignInMessage(challenge.message);
  assert.ok(parsed);
  assert.equal(parsed.domain, 'app.test');
  assert.equal(parsed.uri, `${ORIGIN}/signup.html`);
  assert.equal(parsed.address, wallet.publicKey.toBase58());
  assert.match(parsed.nonce, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(signInMessage(parsed), challenge.message);
});

test('a valid signature returns a session the service accepts', async () => {
  const signIn = service();
  const challenge = await signIn.challenge(wallet.publicKey, ORIGIN);
  const session = await redeem(signIn, challenge.message, wallet);
  assert.equal(session.address, wallet.publicKey.toBase58());

  const accepted = await pulseSessionVerifier(KEY)(`Bearer ${session.token}`);
  assert.equal(accepted, `solana:${wallet.publicKey.toBase58()}`);

  const ttl = Date.parse(session.expiresAt) - Date.now();
  assert.ok(ttl > 23 * 3600_000 && ttl <= 24 * 3600_000);
});

test('the same challenge cannot sign in twice', async () => {
  const signIn = service();
  const challenge = await signIn.challenge(wallet.publicKey, ORIGIN);
  await redeem(signIn, challenge.message, wallet);
  await rejectsWith(redeem(signIn, challenge.message, wallet), 401);
});

test('a signature from another key is refused', async () => {
  const signIn = service();
  const challenge = await signIn.challenge(wallet.publicKey, ORIGIN);
  await rejectsWith(redeem(signIn, challenge.message, Keypair.generate()), 401);
});

test('a challenge older than its window is refused', async () => {
  let clock = Date.parse('2026-12-05T10:00:00.000Z');
  const signIn = service(() => clock);
  const challenge = await signIn.challenge(wallet.publicKey, ORIGIN);
  clock += 10 * 60_000;
  await rejectsWith(redeem(signIn, challenge.message, wallet), 401);
});

test('a message naming another site is refused', async () => {
  const signIn = service();
  const message = signInMessage({
    domain: 'evil.test',
    address: wallet.publicKey.toBase58(),
    uri: 'https://evil.test/signup.html',
    nonce: 'not-issued-by-this-service',
    issuedAt: new Date().toISOString(),
  });
  await rejectsWith(redeem(signIn, message, wallet), 400);
});

test('a message with anything appended is not one this service issues', async () => {
  const signIn = service();
  const challenge = await signIn.challenge(wallet.publicKey, ORIGIN);
  const tampered = `${challenge.message}\nExtra: 1`;
  await rejectsWith(redeem(signIn, tampered, wallet), 400);
});

test('a session signed with another key is refused', async () => {
  const signIn = service();
  const challenge = await signIn.challenge(wallet.publicKey, ORIGIN);
  const session = await redeem(signIn, challenge.message, wallet);
  const otherKey = sessionKey(Buffer.alloc(32, 9));
  assert.equal(await pulseSessionVerifier(otherKey)(`Bearer ${session.token}`), null);
  assert.equal(await pulseSessionVerifier(KEY)('Bearer not-a-token'), null);
});
