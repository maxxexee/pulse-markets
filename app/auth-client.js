/**
 * Browser auth for the sign-up page: Neon's Managed Better Auth client, plus
 * sign-in with a Solana wallet.
 *
 * The page is static, so every call here goes straight to the branch's hosted
 * auth server. `__PULSE_AUTH_URL__` is replaced with that URL when the bundle is
 * built (index-service/src/app/auth-bundle.ts).
 *
 * Each call resolves to `{ ok: true, ... }` or `{ ok: false, message }` instead
 * of throwing, so the form has one shape to handle and no error is swallowed.
 */
import { createAuthClient } from '@neon/auth';

const client = createAuthClient(__PULSE_AUTH_URL__);

const UNREACHABLE = 'Could not reach the auth server. Check your connection and try again.';
const NO_ACCOUNT = 'The account was not created. Try again.';
const UNEXPLAINED = 'That did not work. Try again.';

/** Better Auth codes worth wording for a person; anything else shows its own message. */
const CODE_MESSAGES = {
  USER_ALREADY_EXISTS: 'That email already has an account. Sign in instead.',
  EMAIL_ALREADY_EXISTS: 'That email already has an account. Sign in instead.',
  INVALID_EMAIL: 'Enter an email address with an @ and a domain.',
  INVALID_EMAIL_OR_PASSWORD: 'That email and password do not match.',
  INVALID_PASSWORD: 'That email and password do not match.',
  PASSWORD_TOO_SHORT: 'Use at least 8 characters.',
};

function describeFailure(error) {
  if (typeof error?.code === 'string' && CODE_MESSAGES[error.code] !== undefined) {
    return CODE_MESSAGES[error.code];
  }
  if (typeof error?.message === 'string' && error.message.trim() !== '') {
    return error.message;
  }
  return UNEXPLAINED;
}

/**
 * Runs one client call, giving a thrown response the same shape as a returned
 * failure. Only a rejected fetch means the server was unreachable: Better Auth
 * throws its API error object on a 4xx, and that carries a code to read.
 */
async function run(request, onSuccess) {
  let result;
  try {
    result = await request();
  } catch (error) {
    if (error instanceof TypeError) return { ok: false, message: UNREACHABLE };
    return { ok: false, message: describeFailure(error) };
  }
  if (result?.error) {
    return { ok: false, message: describeFailure(result.error) };
  }
  return onSuccess(result?.data);
}

export function signUpWithEmail({ email, password, name }) {
  return run(
    () => client.signUp.email({ email, password, name }),
    (data) => (data?.user ? { ok: true, user: data.user } : { ok: false, message: NO_ACCOUNT }),
  );
}

export function signInWithEmail({ email, password }) {
  return run(
    () => client.signIn.email({ email, password }),
    (data) => (data?.user ? { ok: true, user: data.user } : { ok: false, message: NO_ACCOUNT }),
  );
}

/**
 * Hands the browser to Google, then back to this page. On success the page
 * navigates away, so the resolved value is only an error.
 */
export function signInWithGoogle() {
  return run(
    () => client.signIn.social({ provider: 'google', callbackURL: window.location.href }),
    () => ({ ok: true }),
  );
}

/** The session a wallet sign-in returns, kept for the wallet service to read. */
const WALLET_SESSION_STORAGE = 'pulse.wallet.session';
const WALLET_ID_STORAGE = 'pulse.wallet.id';
const NO_SERVICE = 'The wallet service is not configured on this deploy.';
const DECLINED = 'The wallet request was declined.';

/**
 * Wallets the picker offers, in the order a reader is most likely to hold one.
 *
 * Globals are read at call time, so a late-loading or disabled extension is
 * reflected the next time the picker opens. `window.solana` alone cannot name a
 * wallet, because more than one extension claims it, so each entry reads its own
 * global first and falls back only to a provider that identifies itself.
 */
const WALLETS = [
  {
    id: 'phantom',
    name: 'Phantom',
    installUrl: 'https://phantom.app/download',
    injected: () => [
      window.phantom?.solana,
      window.solana?.isPhantom === true ? window.solana : null,
    ],
  },
  {
    id: 'solflare',
    name: 'Solflare',
    installUrl: 'https://solflare.com/download',
    injected: () => [
      window.solflare,
      window.solana?.isSolflare === true ? window.solana : null,
    ],
  },
  {
    id: 'backpack',
    name: 'Backpack',
    installUrl: 'https://backpack.app/download',
    injected: () => [window.backpack?.solana, window.backpack],
  },
  {
    id: 'jupiter',
    name: 'Jupiter',
    installUrl: 'https://jup.ag/wallet',
    injected: () => [window.jupiter?.solana, window.jupiter],
  },
];

function walletBase() {
  return (window.PULSE_WALLET_URL || '').replace(/\/+$/, '');
}

/** A provider is usable only if it can both connect and sign a message. */
function canSign(provider) {
  return (
    provider !== null &&
    typeof provider === 'object' &&
    typeof provider.connect === 'function' &&
    typeof provider.signMessage === 'function'
  );
}

function walletEntry(id) {
  return WALLETS.find((wallet) => wallet.id === id) ?? null;
}

/** The injected provider for one wallet, or null when it is not installed. */
function walletProvider(id) {
  const entry = walletEntry(id);
  if (entry === null) return null;
  return entry.injected().find(canSign) ?? null;
}

/**
 * What the picker shows: every supported wallet, whether this browser has it,
 * and where to install the ones it does not. Detection runs per call.
 */
export function walletCatalog() {
  return WALLETS.map(({ id, name, installUrl }) => ({
    id,
    name,
    installUrl,
    installed: walletProvider(id) !== null,
  }));
}

function clearWalletSession() {
  try {
    window.localStorage.removeItem(WALLET_SESSION_STORAGE);
    window.localStorage.removeItem(WALLET_ID_STORAGE);
  } catch {
    // Storage can be blocked; the sign-in itself still worked.
  }
}

/** The stored wallet session, or null when it is absent or has expired. */
function readWalletSession() {
  let stored;
  try {
    stored = JSON.parse(window.localStorage.getItem(WALLET_SESSION_STORAGE) || 'null');
  } catch {
    return null;
  }
  if (typeof stored?.token !== 'string' || typeof stored?.address !== 'string') return null;
  if (typeof stored.expiresAt !== 'string' || Date.parse(stored.expiresAt) <= Date.now()) {
    clearWalletSession();
    return null;
  }
  return stored;
}

function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return window.btoa(binary);
}

async function postJson(path, body) {
  const response = await fetch(walletBase() + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    return { ok: false, message: payload.error || 'The wallet service refused the request.' };
  }
  return { ok: true, payload };
}

/**
 * Signs the service's challenge with the chosen wallet and keeps the session.
 *
 * The wallet signs a message, never a transaction: this only proves which
 * address is asking to sign in. The wallet holds the funds and signs every
 * trade the account makes.
 *
 * @param {string} id a wallet id from {@link walletCatalog}
 */
export async function signInWithWallet(id) {
  const entry = walletEntry(id);
  if (entry === null) return { ok: false, message: UNEXPLAINED };
  const provider = walletProvider(id);
  if (provider === null) {
    return {
      ok: false,
      message: `${entry.name} is not installed in this browser.`,
      installUrl: entry.installUrl,
    };
  }
  if (walletBase() === '') return { ok: false, message: NO_SERVICE };
  try {
    const connection = await provider.connect();
    const address = (connection?.publicKey ?? provider.publicKey)?.toString() ?? '';
    if (address === '') {
      return { ok: false, message: 'The wallet did not share an address.' };
    }
    const challenge = await postJson('/wallet/auth/challenge', { address });
    if (!challenge.ok) return challenge;
    const message = challenge.payload.message;
    if (typeof message !== 'string') return { ok: false, message: UNEXPLAINED };

    const signed = await provider.signMessage(new TextEncoder().encode(message), 'utf8');
    const signature = signed?.signature ?? signed;
    if (signature === undefined) return { ok: false, message: UNEXPLAINED };

    const session = await postJson('/wallet/auth', {
      message,
      signature: toBase64(new Uint8Array(signature)),
    });
    if (!session.ok) return session;
    window.localStorage.setItem(WALLET_SESSION_STORAGE, JSON.stringify(session.payload));
    window.localStorage.setItem(WALLET_ID_STORAGE, id);
    return { ok: true, user: { wallet: session.payload.address } };
  } catch (error) {
    if (error?.code === 4001) return { ok: false, message: DECLINED };
    return { ok: false, message: describeFailure(error) };
  }
}

/**
 * Mints the short-lived token the wallet service verifies.
 *
 * Neon Auth keeps the session; this only reads its bearer token, so the page
 * never sees a wallet key.
 */
export function getToken() {
  const wallet = readWalletSession();
  if (wallet !== null) return Promise.resolve({ ok: true, token: wallet.token });
  return run(
    () => client.getSession(),
    (data) => ({ ok: true, token: data?.session?.token ?? null }),
  );
}

export function getWalletAddress() {
  return readWalletSession()?.address ?? null;
}

/**
 * The injected provider behind this wallet session, or null when it is gone.
 *
 * The provider is not necessarily connected yet after a redirect; callers ask
 * it to connect before signing, which is also where the wallet prompts.
 */
export function getWalletProvider() {
  const session = readWalletSession();
  if (session === null) return null;
  let id = null;
  try {
    id = window.localStorage.getItem(WALLET_ID_STORAGE);
  } catch {
    // Fall back to scanning for the session address below.
  }
  if (id !== null) {
    const provider = walletProvider(id);
    if (provider !== null) return provider;
  }
  for (const entry of WALLETS) {
    const provider = walletProvider(entry.id);
    if (provider !== null && provider.publicKey?.toString() === session.address) return provider;
  }
  return null;
}

export function getCurrentUser() {
  const wallet = readWalletSession();
  if (wallet !== null) {
    return Promise.resolve({ ok: true, user: { wallet: wallet.address } });
  }
  return run(
    () => client.getSession(),
    (data) => (data?.user ? { ok: true, user: data.user } : { ok: true, user: null }),
  );
}

export function signOut() {
  clearWalletSession();
  return run(
    () => client.signOut(),
    () => ({ ok: true }),
  );
}
