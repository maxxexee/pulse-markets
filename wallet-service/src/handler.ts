/**
 * The wallet service's HTTP surface: one routing table, no state of its own.
 *
 * Every route authenticates first, then acts for the account in the token. The
 * route bodies live in routes.ts; this file only decides which one runs and
 * turns a thrown error into a response.
 */
import { agentView } from './agent.ts';
import { address, corsHeaders, failure, json } from './http.ts';
import {
  account,
  agentDeps,
  claim,
  isSelfCustody,
  launch,
  legacyWithdraw,
  openPulse,
  provision,
  PUBLIC_BOOK_LIMIT,
  redeem,
  selfWalletView,
  signIn,
  signInChallenge,
  stake,
  stakeConfirm,
  walletView,
  withdraw,
  type HandlerDeps,
  type WalletAccounts,
} from './routes.ts';
import { marketView, swap, tokens } from './trade.ts';
import {
  perpAccount,
  perpClose,
  perpDeposit,
  perpOpen,
  perpQuote,
  perpSweep,
  perpWithdraw,
} from './perp-routes.ts';

export type { HandlerDeps, WalletAccounts };

async function route(
  deps: HandlerDeps,
  request: Request,
  path: string,
  cors: Record<string, string>,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json(405, { error: 'method' }, cors);
  }
  if (request.method === 'GET' && path === '/health') {
    // `perp` is reported because the desk is off unless a vault key is set, and
    // a deploy that lost it refuses every margin route. A monitor should see
    // that from outside without a session.
    return json(
      200,
      { ok: true, perp: deps.vault !== undefined, commit: process.env.PULSE_BUILD_COMMIT || null },
      cors,
    );
  }
  if (request.method === 'POST' && path === '/wallet/auth/challenge') {
    return await signInChallenge(deps, request, cors);
  }
  if (request.method === 'POST' && path === '/wallet/auth') {
    return await signIn(deps, request, cors);
  }
  if (request.method === 'GET' && (path === '/wallet' || path === '')) {
    const userId = await account(deps, request);
    if (isSelfCustody(userId)) return await selfWalletView(deps, userId, cors);
    return await walletView(deps, userId, await provision(deps, userId), cors);
  }
  if (request.method === 'POST' && path === '/wallet/stake') {
    return await stake(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/stake/confirm') {
    return await stakeConfirm(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/legacy/withdraw') {
    return await legacyWithdraw(deps, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/claim') {
    return await claim(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/redeem') {
    return await redeem(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/withdraw') {
    return await withdraw(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/pulse') {
    return await openPulse(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/launch') {
    return await launch(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'GET' && path === '/trades') {
    const vault = address(new URL(request.url).searchParams.get('vault'), 'vault');
    const trades = await deps.store.publicStakes(vault.toBase58(), PUBLIC_BOOK_LIMIT);
    return json(200, { vault: vault.toBase58(), trades }, cors);
  }
  if (request.method === 'GET' && path === '/agent') {
    return json(200, await agentView(agentDeps(deps)), cors);
  }
  if (request.method === 'GET' && path === '/market') {
    return await marketView(deps, request, cors);
  }
  if (request.method === 'GET' && path === '/wallet/tokens') {
    return await tokens(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/wallet/swap') {
    return await swap(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'GET' && path === '/perp') {
    return await perpAccount(deps, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/perp/quote') {
    return await perpQuote(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/perp/open') {
    return await perpOpen(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/perp/close') {
    return await perpClose(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/perp/deposit') {
    return await perpDeposit(deps, request, await account(deps, request), cors);
  }
  if (request.method === 'POST' && path === '/perp/withdraw') {
    return await perpWithdraw(deps, request, await account(deps, request), cors);
  }

  if (request.method === 'POST' && path === '/perp/sweep') {
    return await perpSweep(deps, request, await account(deps, request), cors);
  }
  return json(404, { error: 'not-found' }, cors);
}

export function createHandler(deps: HandlerDeps): { fetch(request: Request): Promise<Response> } {
  return {
    async fetch(request: Request): Promise<Response> {
      const cors = corsHeaders(request, deps.config);
      if (cors === null) return json(403, { error: 'origin' }, { vary: 'origin' });
      const path = new URL(request.url).pathname.replace(/\/+$/, '');

      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: cors });
      }

      try {
        return await route(deps, request, path, cors);
      } catch (error) {
        return failure(error, cors);
      }
    },
  };
}
