/**
 * The vaults the site is allowed to show, and what state each one is in.
 *
 * The registry is hand written because a vault address is a decision, not a
 * discovery: anything that scans the program for accounts would put a stranger's
 * vault on the page. Chain state is read into a separate generated file, so the
 * input can never be rewritten by a run.
 */

import type { ChainVaultState } from '../adapters/bet-vault.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export class VaultRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultRegistryError';
  }
}

interface VaultTerms {
  readonly topic: string;
  readonly kind: 'trend' | 'attention';
  /** Entity a subject market settles, absent on a headline index vault. */
  readonly entityId?: string;
  readonly epochDay: string;
  readonly threshold: number;
  readonly comparison: 'above' | 'below';
}

export interface VaultEntry extends VaultTerms {
  readonly vault: string;
  readonly note?: string;
}

export type VaultPhase =
  | 'staking'
  | 'below-minimum'
  | 'ready-to-launch'
  | 'trading'
  | 'awaiting-resolution'
  | 'settled'
  | 'voided';

export interface VaultReadout {
  readonly phase: VaultPhase;
  /** Why the vault is in this phase, in the words the page shows. */
  readonly reason: string;
}

export interface VaultDocumentEntry extends VaultEntry {
  readonly state: ChainVaultState | null;
  readonly error: string | null;
  readonly readout: VaultReadout | null;
}

export interface VaultDocument {
  readonly schema: 'pulse.vaults/1';
  readonly checkedAt: string;
  readonly rpcUrl: string;
  readonly programId: string;
  readonly vaults: readonly VaultDocumentEntry[];
}

function field(raw: Record<string, unknown>, name: string, where: string): unknown {
  const value = raw[name];
  if (value === undefined) {
    throw new VaultRegistryError(`${where}: missing ${name}`);
  }
  return value;
}

/** The terms of the market a vault settles, as the registry states them. */
function parseTerms(record: Record<string, unknown>, where: string): VaultTerms {
  const topic = field(record, 'topic', where);
  if (typeof topic !== 'string' || topic.trim() === '') {
    throw new VaultRegistryError(`${where}: topic is empty`);
  }
  const kind = record['kind'];
  if (kind !== 'trend' && kind !== 'attention') {
    throw new VaultRegistryError(`${where}: kind must be trend or attention`);
  }
  const comparison = record['comparison'];
  if (comparison !== 'above' && comparison !== 'below') {
    throw new VaultRegistryError(`${where}: comparison must be above or below`);
  }
  const epochDay = field(record, 'epochDay', where);
  if (typeof epochDay !== 'string' || !DAY.test(epochDay)) {
    throw new VaultRegistryError(`${where}: epochDay must be YYYY-MM-DD`);
  }
  const threshold = field(record, 'threshold', where);
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
    throw new VaultRegistryError(`${where}: threshold must be a number`);
  }
  const entityId = record['entityId'];
  if (entityId !== undefined && typeof entityId !== 'string') {
    throw new VaultRegistryError(`${where}: entityId must be a string`);
  }
  return {
    topic,
    kind,
    ...(typeof entityId === 'string' ? { entityId } : {}),
    epochDay,
    threshold,
    comparison,
  };
}

function parseEntry(raw: unknown, index: number): VaultEntry {
  const where = `vaults[${index}]`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new VaultRegistryError(`${where}: not an object`);
  }
  const record = raw as Record<string, unknown>;
  const vault = field(record, 'vault', where);
  if (typeof vault !== 'string' || !ADDRESS.test(vault)) {
    throw new VaultRegistryError(`${where}: vault is not a base58 address`);
  }
  const note = record['note'];
  if (note !== undefined && typeof note !== 'string') {
    throw new VaultRegistryError(`${where}: note must be a string`);
  }
  return {
    vault,
    ...parseTerms(record, where),
    ...(typeof note === 'string' ? { note } : {}),
  };
}

/** Parses the registry, naming the entry that is wrong rather than the file. */
export function parseVaultRegistry(raw: unknown): readonly VaultEntry[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new VaultRegistryError('registry is not an object');
  }
  const vaults = (raw as { vaults?: unknown }).vaults;
  if (!Array.isArray(vaults)) {
    throw new VaultRegistryError('registry has no vaults array');
  }
  const seen = new Set<string>();
  const entries = vaults.map(parseEntry);
  for (const entry of entries) {
    if (seen.has(entry.vault)) {
      throw new VaultRegistryError(`vault listed twice: ${entry.vault}`);
    }
    seen.add(entry.vault);
  }
  return entries;
}

/** Base units to a display amount, keeping the digits the chain actually holds. */
export function formatUnits(value: string, decimals: number): number {
  return Number(value) / 10 ** decimals;
}

function money(state: ChainVaultState, value: string): string {
  return formatUnits(value, state.decimals).toFixed(2);
}

/**
 * The phase a vault is in, and the sentence that explains it.
 *
 * Every branch is a state the program can be in, so the page never has to guess
 * from a balance whether a row is tradeable. The wording is here rather than in
 * the dashboard because it is a claim about the chain, and it has a test.
 */
export function vaultReadout(state: ChainVaultState, nowSecs: number): VaultReadout {
  if (state.voided) {
    return { phase: 'voided', reason: 'Voided. Every stake is refundable pro-rata.' };
  }
  if (state.settled) {
    const side = state.winningSide === 1 ? 'yes' : state.winningSide === 2 ? 'no' : 'no side';
    return {
      phase: 'settled',
      reason: `Settled ${side} from a ${money(state, state.payoutPool)} pool. The pot is frozen.`,
    };
  }
  return state.launched ? launchedReadout(state, nowSecs) : openReadout(state, nowSecs);
}

/** A vault that has launched: trading until its market end, then waiting. */
function launchedReadout(state: ChainVaultState, nowSecs: number): VaultReadout {
  if (nowSecs < state.marketEndTs) {
    return {
      phase: 'trading',
      reason: `Launched at ${state.priceBps / 100}% yes. The stakes set that price.`,
    };
  }
  return {
    phase: 'awaiting-resolution',
    reason: 'Past its market end and not resolved yet. Nothing more can be staked.',
  };
}

/** A vault still inside its commit window, or one that closed under the floor. */
function openReadout(state: ChainVaultState, nowSecs: number): VaultReadout {
  if (nowSecs < state.commitEndTs) {
    const closes = new Date(state.commitEndTs * 1000).toISOString();
    const count = `${state.commitCount} stake${state.commitCount === 1 ? '' : 's'} so far.`;
    return { phase: 'staking', reason: `Staking open until ${closes}. ${count}` };
  }
  const total = formatUnits(state.stakeTotal, state.decimals);
  const minimum = formatUnits(state.minTotal, state.decimals);
  if (total < minimum) {
    return {
      phase: 'below-minimum',
      reason: `No market yet: ${total.toFixed(2)} staked against a ${minimum.toFixed(2)} minimum, so it cannot launch.`,
    };
  }
  return {
    phase: 'ready-to-launch',
    reason: 'Staking closed above the minimum. Waiting for launch.',
  };
}

/** Joins the registry with what the chain said, keeping a failed read as a row. */
export function vaultDocument(
  entries: readonly VaultEntry[],
  read: (entry: VaultEntry) => Promise<ChainVaultState | null>,
  meta: { readonly checkedAt: string; readonly rpcUrl: string; readonly programId: string },
  nowSecs: number,
): Promise<VaultDocument> {
  return Promise.all(
    entries.map(async (entry): Promise<VaultDocumentEntry> => {
      try {
        const state = await read(entry);
        return {
          ...entry,
          state,
          error: state === null ? 'no account at this address' : null,
          readout: state === null ? null : vaultReadout(state, nowSecs),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ...entry, state: null, error: message, readout: null };
      }
    }),
  ).then((vaults) => ({
    schema: 'pulse.vaults/1' as const,
    checkedAt: meta.checkedAt,
    rpcUrl: meta.rpcUrl,
    programId: meta.programId,
    vaults,
  }));
}
