/**
 * Browser client for the Pulse wallet service.
 *
 * The page never holds a key. It asks the service to sign an intent (stake,
 * create, launch) for the signed-in account, presenting the Neon Auth token the
 * auth bundle mints. Every failure resolves to a readable message, because the
 * service's own refusals carry the reason.
 */

import { getToken } from '../auth-client.bundle.js';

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

window.PulseWallet = {
  wallet: () => call('/wallet'),
  stake: (vault, side, amount) => call('/wallet/stake', { vault, side, amount }),
  create: (input) => call('/wallet/pulse', input),
  launch: (vault) => call('/wallet/launch', { vault }),
  claim: (vault) => call('/wallet/claim', { vault }),
  redeem: (market) => call('/wallet/redeem', { market }),
  withdraw: (address, amount) => call('/wallet/withdraw', { address, amount }),
  trades: (vault) => read('/trades?vault=' + encodeURIComponent(vault)),
  agent: () => read('/agent'),
  market: (address) => read('/market?market=' + encodeURIComponent(address)),
  tokens: (market) => call('/wallet/tokens?market=' + encodeURIComponent(market)),
  swap: (market, direction, amount, minOutput) =>
    call('/wallet/swap', {
      market,
      direction,
      amount,
      ...(minOutput === undefined ? {} : { minOutput }),
    }),
};
window.dispatchEvent(new Event('pulse-wallet-ready'));
