import { Keypair, PublicKey } from '@solana/web3.js';
import type { Side, VaultRead } from '@pulse/pm-amm-tx';
import type { Chain } from './chain.ts';
import type { WalletConfig } from './config.ts';
import type { StakeRecord, StakeView, StoredWallet } from './store.ts';

/**
 * The demo counterparty.
 *
 * It is an ordinary account with its own wallet and its own money, not a
 * simulated fill: the counter-trade is a second signed transaction that pays
 * its own fee. It fades every stake Pulse places for a signed-in account, so a
 * pulse is never a pool with one voice in it.
 */
export const AGENT_ACCOUNT_ID = 'pulse:contrarian';
export const AGENT_NAME = 'FADE';

/** The store surface the agent needs. WalletStore satisfies it. */
export interface AgentStore {
  get(accountId: string): Promise<StoredWallet | null>;
  provision(accountId: string): Promise<StoredWallet>;
  claimFunding(accountId: string): Promise<boolean>;
  finishFunding(accountId: string, funded: boolean): Promise<void>;
  recordStake(record: StakeRecord): Promise<void>;
  agentStakes(limit: number): Promise<readonly StakeView[]>;
}

export interface AgentDeps {
  readonly chain: Chain;
  readonly store: AgentStore;
  readonly config: WalletConfig;
  readonly ensureFunded: (accountId: string, wallet: StoredWallet) => Promise<void>;
}

export interface CounterInput {
  readonly vaultAddress: string;
  readonly userSide: Side;
  /** The vault as it read after the user's stake confirmed. */
  readonly vault: VaultRead;
}

export type AgentCounter =
  | {
      readonly ok: true;
      readonly address: string;
      readonly side: Side;
      readonly amount: number;
      readonly signature: string;
      readonly reason: string;
    }
  | { readonly ok: false; readonly reason: string };

export interface AgentView {
  readonly address: string;
  readonly sol: number;
  readonly collateral: number;
  readonly trades: readonly StakeView[];
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function opposite(side: Side): Side {
  return side === 'yes' ? 'no' : 'yes';
}

function keypair(wallet: StoredWallet): Keypair {
  return Keypair.fromSecretKey(wallet.secretKey);
}

/**
 * Why the agent took the other side, in the numbers that set the price.
 *
 * The pool split is read from the vault after the user's stake, so the sentence
 * describes the price the counter-trade actually paid.
 */
export function fadeThesis(input: {
  side: Side;
  amount: number;
  yes: number;
  no: number;
}): string {
  const label = input.side === 'yes' ? 'YES' : 'NO';
  const pot = input.yes + input.no;
  const sideTotal = input.side === 'yes' ? input.yes : input.no;
  const cents = pot > 0 ? Math.round((sideTotal / pot) * 100) : 0;
  const payout = sideTotal > 0 ? `${(pot / sideTotal).toFixed(2)}x` : 'the whole pot';
  return (
    `The pool sits at ${usd(input.yes)} yes to ${usd(input.no)} no, so the agent takes ` +
    `${label} with ${usd(input.amount)}. ${label} costs ${cents} cents on the dollar and pays ` +
    `${payout} if the signed snapshot lands against the side you just bought.`
  );
}

async function blocked(
  deps: AgentDeps,
  wallet: StoredWallet,
  input: CounterInput,
  amountBase: bigint,
): Promise<AgentCounter | null> {
  const vault = input.vault;
  if (vault.settled || vault.voided) {
    return { ok: false, reason: 'This pulse is already closed, so the agent sat it out.' };
  }
  if (Math.floor(Date.now() / 1000) >= vault.commitEndTs) {
    return { ok: false, reason: 'Staking closed before the agent could take the other side.' };
  }
  const balances = await deps.chain.balances(new PublicKey(wallet.address));
  const needed = Number(amountBase) / 10 ** deps.config.collateralDecimals;
  if (balances.collateral + 1e-9 < needed) {
    return {
      ok: false,
      reason: 'The agent wallet is out of test dollars, so it sat this one out.',
    };
  }
  return null;
}

async function fill(
  deps: AgentDeps,
  wallet: StoredWallet,
  input: CounterInput,
  amountBase: bigint,
): Promise<AgentCounter> {
  const side = opposite(input.userSide);
  const decimals = deps.config.collateralDecimals;
  const yes = Number(input.vault.yesTotal) / 10 ** decimals;
  const no = Number(input.vault.noTotal) / 10 ** decimals;
  const amount = Number(amountBase) / 10 ** decimals;
  const signature = await deps.chain.stake(
    keypair(wallet),
    new PublicKey(input.vaultAddress),
    side,
    amountBase,
  );
  const reason = fadeThesis({ side, amount, yes, no });
  await deps.store
    .recordStake({
      vault: input.vaultAddress,
      address: wallet.address,
      role: 'agent',
      side,
      amountBase,
      decimals,
      signature,
      note: reason,
    })
    .catch((error: unknown) => console.error('recording the agent trade failed', error));
  return { ok: true, address: wallet.address, side, amount, signature, reason };
}

/**
 * Takes the side the user did not, with the agent's own key.
 *
 * The user's stake is already confirmed when this runs, so a refusal here is
 * reported beside a successful position instead of failing it.
 */
export async function counterStake(
  deps: AgentDeps,
  input: CounterInput,
): Promise<AgentCounter> {
  try {
    const wallet = await deps.store.provision(AGENT_ACCOUNT_ID);
    await deps.ensureFunded(AGENT_ACCOUNT_ID, wallet);
    const amountBase = deps.config.agentStakeBaseUnits;
    const refusal = await blocked(deps, wallet, input, amountBase);
    if (refusal !== null) return refusal;
    return await fill(deps, wallet, input, amountBase);
  } catch (error) {
    console.error('the agent counter-trade failed', error instanceof Error ? error.message : error);
    return {
      ok: false,
      reason: 'The agent could not place its counter-trade. Your stake is unaffected.',
    };
  }
}

/** The agent's wallet and its last trades, for the Agent page. */
export async function agentView(deps: AgentDeps): Promise<AgentView> {
  const wallet = await deps.store.provision(AGENT_ACCOUNT_ID);
  await deps.ensureFunded(AGENT_ACCOUNT_ID, wallet);
  const balances = await deps.chain.balances(new PublicKey(wallet.address));
  const trades = await deps.store.agentStakes(10);
  return {
    address: wallet.address,
    sol: balances.sol,
    collateral: balances.collateral,
    trades,
  };
}
