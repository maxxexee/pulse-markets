/**
 * Browser client for the Pulse wallet service.
 *
 * For Google and email accounts the service signs each intent. For a wallet
 * sign-in it returns an unsigned transaction instead, and the wallet the reader
 * connected signs it here. Every failure resolves to a readable message,
 * because the service's own refusals carry the reason.
 */

import { getToken, getWalletProvider } from '../auth-client.bundle.js?v=20261206-self';

// The published value is an origin, which may carry a trailing slash. Joining
// `...tech//wallet` is a different path to the function, and it answers 404.
const BASE = (window.PULSE_WALLET_URL || '').replace(/\/+$/, '');

async function call(path, body) {
  if (BASE === '') throw new Error('The wallet service is not configured on this deploy.');
  const auth = await getToken();
  if (!auth.ok || !auth.token) throw new Error('Sign in to use your Pulse wallet.');
  const response = await fetch(BASE + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: 'Bearer ' + auth.token,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch (error) {
    payload = {};
  }
  if (!response.ok) throw new Error(payload.error || 'The wallet service refused the request.');
  return payload;
}

/**
 * Reads an open book, which needs no token: the buyers and their transactions
 * are public on chain, and the agent page is a public participant.
 */
async function read(path) {
  if (BASE === '') throw new Error('The wallet service is not configured on this deploy.');
  const response = await fetch(BASE + path, { cache: 'no-store' });
  let payload = {};
  try {
    payload = await response.json();
  } catch (error) {
    payload = {};
  }
  if (!response.ok) throw new Error(payload.error || 'The wallet service refused the request.');
  return payload;
}

/** Asks the injected wallet to connect and returns it ready to sign. */
async function walletSigner() {
  const provider = getWalletProvider();
  if (!provider) throw new Error('Reconnect the wallet you signed in with to sign this.');
  await provider.connect();
  return provider;
}

/** Sends a service-built transaction when the response is for a wallet account. */
async function sendPrepared(result) {
  if (typeof result.transaction !== 'string') return result;
  if (!window.PulseSign) throw new Error('The wallet signer did not load; reload the page.');
  const provider = await walletSigner();
  const signature = await window.PulseSign.signAndSend(result.transaction, provider);
  return { ...result, signature };
}

window.PulseWallet = {
  wallet: () => call('/wallet'),
  stake: async (vault, side, amount) => {
    const result = await call('/wallet/stake', { vault, side, amount });
    if (!result.transaction) return result;
    const signed = await sendPrepared(result);
    return call('/wallet/stake/confirm', { vault, side, amount, signature: signed.signature });
  },
  create: async (input) => sendPrepared(await call('/wallet/pulse', input)),
  launch: async (vault) => sendPrepared(await call('/wallet/launch', { vault })),
  claim: async (vault) => sendPrepared(await call('/wallet/claim', { vault })),
  redeem: async (market) => sendPrepared(await call('/wallet/redeem', { market })),
  withdraw: (address, amount) => call('/wallet/withdraw', { address, amount }),
  legacyWithdraw: () => call('/wallet/legacy/withdraw', {}),
  trades: (vault) => read('/trades?vault=' + encodeURIComponent(vault)),
  agent: () => read('/agent'),
  market: (address) => read('/market?market=' + encodeURIComponent(address)),
  tokens: (market) => call('/wallet/tokens?market=' + encodeURIComponent(market)),
  perpAccount: () => call('/perp'),
  perpQuote: (input) => call('/perp/quote', input),
  perpOpen: (input) => call('/perp/open', input),
  perpClose: (input) => call('/perp/close', input),
  perpDeposit: async (amount) => sendPrepared(await call('/perp/deposit', { amount })),
  perpWithdraw: async (amount) => sendPrepared(await call('/perp/withdraw', { amount })),
  perpSweep: (input) => call('/perp/sweep', input),
  swap: async (market, direction, amount, minOutput) =>
    sendPrepared(
      await call('/wallet/swap', {
        market,
        direction,
        amount,
        ...(minOutput === undefined ? {} : { minOutput }),
      }),
    ),
};
window.dispatchEvent(new Event('pulse-wallet-ready'));
