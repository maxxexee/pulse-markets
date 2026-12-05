import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ACTIVE_DEFINITION_ID } from '@pulse/index-core/active-definition.ts';
import {
  createMarketSpec,
  DEFAULT_MIN_CONFIDENCE,
  MarketError,
  type MarketDefinition,
  type MarketSpec,
} from './domain/market.ts';
import { resolveMarket } from './domain/resolution.ts';
import {
  createTrendMarketSpec,
  TrendMarketError,
  type TrendComparison,
  type TrendMarketDefinition,
  type TrendMarketSpec,
} from './domain/trend-market.ts';
import { resolveTrendMarket } from './domain/trend-resolution.ts';
import { readSignedSnapshot, SnapshotReadError } from './adapters/snapshot.ts';
import { readSignedTrendEpochFile, TrendEpochReadError } from './adapters/trends.ts';
import { TREND_DEFINITION_ID } from '@pulse/index-core/trend-epoch.ts';
import { readVaultState } from './adapters/bet-vault.ts';
import { parseVaultRegistry, vaultDocument } from './app/vault-registry.ts';
import {
  ChainError,
  chainConfigFromEnv,
  claimBetOnChain,
  commitOnChain,
  createOnChain,
  createVaultOnChain,
  launchVaultOnChain,
  resolveOnChain,
  resolveVaultOnChain,
  settleVaultOnChain,
} from './adapters/pm-amm.ts';

const USAGE = `Usage:
  node src/cli.ts create --threshold 55 --comparison above --day 2026-11-20 --signer <base58> [--entity nvidia]
  node src/cli.ts create --kind trend --article Grand_Theft_Auto_VI --threshold 300 \\
    --comparison above --day 2026-11-20 --signer <base58> --definition-sha256 <64 hex>
  node src/cli.ts resolve --spec market.json --snapshot snapshots/2026-11-20.json [--now ISO] [--out resolution.json]
  node src/cli.ts resolve --kind trend --spec market.json --trends snapshots/trends/2026-11-20.json

Bet vault, the flow that settles from the pot:
  node src/cli.ts vault-open --name "PULSE GTA VI above 300 on 2026-12-01" \\
    --commit-secs 3600 --market-secs 86400 --min-total 20 --lp-bps 5000
  node src/cli.ts vault-bet --vault <betVault> --side yes --amount 5
  node src/cli.ts vault-launch --vault <betVault>
  node src/cli.ts vault-resolve --vault <betVault> --kind trend --spec market.json \\
    --trends snapshots/trends/2026-12-01.json
  node src/cli.ts vault-settle --vault <betVault>
  node src/cli.ts vault-claim --vault <betVault>
  node src/cli.ts vault-state [--registry ../markets/vaults.json] [--out ../markets/vault-state.json]

vault-resolve settles from the signed snapshot when --spec and --trends are given,
and takes --side yes|no when the outcome is already known. The resolver key must be
the one the vault was opened with.

create prints the full market spec, including the id derived from its terms.
resolve prints the settlement record. Both exit 1 on a rejected input.

Add --on-chain to also act on the pm-AMM program. create takes
--duration-secs, --initial-price-bps and --deposit-usdc; resolve takes the
market address with --market. Chain settings come from PULSE_KEYPAIR (required),
PULSE_RPC_URL, PULSE_PM_AMM_PROGRAM and PULSE_USDC_MINT.`;

function required(values: Record<string, string | boolean | undefined>, name: string): string {
  const value = values[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`--${name} is required`);
  }
  return value;
}

/** Flag that may be absent, so older market files keep rebuilding the same id. */
function optional(
  values: Record<string, string | boolean | undefined>,
  name: string,
): string | undefined {
  const value = values[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Spreads the pinned hash only when it is present, since the field is optional. */
function pinnedFrom(hash: string | undefined): { definitionSha256?: string } {
  return hash === undefined ? {} : { definitionSha256: hash };
}

function trendMarketFrom(
  values: Record<string, string | boolean | undefined>,
): TrendMarketSpec {
  const article = required(values, 'article');
  const definition: TrendMarketDefinition = {
    kind: 'trend-momentum',
    definitionId: TREND_DEFINITION_ID,
    definitionSha256: required(values, 'definition-sha256'),
    signer: required(values, 'signer'),
    article,
    topic: optional(values, 'topic') ?? article.replaceAll('_', ' '),
    threshold: Number(required(values, 'threshold')),
    comparison: required(values, 'comparison') as TrendComparison,
    epochDay: required(values, 'day'),
    minViews: Number(values['min-views'] ?? 20_000),
    minBaselineDays: Number(values['min-baseline-days'] ?? 3),
    createdAt: required(values, 'created-at'),
  };
  return createTrendMarketSpec(definition);
}

function marketFrom(
  values: Record<string, string | boolean | undefined>,
): MarketSpec | TrendMarketSpec {
  if (values.kind === 'trend') {
    return trendMarketFrom(values);
  }
  const entityId = optional(values, 'entity');
  const definition: MarketDefinition = {
    definitionId: required(values, 'definition'),
    ...pinnedFrom(optional(values, 'definition-sha256')),
    signer: required(values, 'signer'),
    threshold: Number(required(values, 'threshold')),
    comparison: required(values, 'comparison') as MarketDefinition['comparison'],
    epochDay: required(values, 'day'),
    ...(entityId === undefined ? {} : { entityId }),
    minConfidence: Number(values['min-confidence'] ?? DEFAULT_MIN_CONFIDENCE),
    createdAt: required(values, 'created-at'),
  };
  return createMarketSpec(definition);
}

async function create(values: Record<string, string | boolean | undefined>): Promise<void> {
  const spec = marketFrom(values);
  process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
  if (values['on-chain'] !== true) {
    return;
  }
  const market = await createOnChain(chainConfigFromEnv(process.env), spec, {
    durationSecs: Number(values['duration-secs'] ?? 86_400),
    initialPriceBps: Number(values['initial-price-bps'] ?? 5000),
    depositUsdc: Number(values['deposit-usdc'] ?? 0),
  });
  process.stderr.write(
    `on-chain market ${market.marketPda} (id ${market.marketId}) signature ${market.signature}\n`,
  );
}

/** Rebuilds the spec from its own fields so stray keys cannot change the id. */
function specFromFile(raw: Partial<MarketSpec>): MarketSpec {
  const spec = createMarketSpec({
    definitionId: raw.definitionId as string,
    ...pinnedFrom(raw.definitionSha256),
    signer: raw.signer as string,
    threshold: raw.threshold as number,
    comparison: raw.comparison as MarketDefinition['comparison'],
    epochDay: raw.epochDay as string,
    ...(raw.entityId === undefined ? {} : { entityId: raw.entityId }),
    minConfidence: raw.minConfidence as number,
    createdAt: raw.createdAt as string,
  });
  if (spec.id !== raw.id) {
    throw new MarketError('invalid-definition', 'market id does not match its terms');
  }
  return spec;
}

/** Rebuilds trend terms from their fields so stray keys cannot change the id. */
function trendSpecFromFile(raw: Partial<TrendMarketSpec>): TrendMarketSpec {
  const spec = createTrendMarketSpec({
    kind: 'trend-momentum',
    definitionId: raw.definitionId as typeof TREND_DEFINITION_ID,
    definitionSha256: raw.definitionSha256 as string,
    signer: raw.signer as string,
    article: raw.article as string,
    topic: raw.topic as string,
    threshold: raw.threshold as number,
    comparison: raw.comparison as TrendComparison,
    epochDay: raw.epochDay as string,
    minViews: raw.minViews as number,
    minBaselineDays: raw.minBaselineDays as number,
    createdAt: raw.createdAt as string,
  });
  if (spec.id !== raw.id) {
    throw new TrendMarketError('invalid-definition', 'market id does not match its terms');
  }
  return spec;
}

async function emitResolution(
  values: Record<string, string | boolean | undefined>,
  body: string,
  outcome: 'yes' | 'no',
): Promise<void> {
  const out = values.out;
  if (typeof out === 'string') {
    await writeFile(out, body, 'utf8');
  }
  process.stdout.write(body);
  if (values['on-chain'] === true) {
    const market = required(values, 'market');
    const signature = await resolveOnChain(
      chainConfigFromEnv(process.env),
      market,
      outcome,
    );
    process.stderr.write(`on-chain resolved ${outcome} signature ${signature}\n`);
  }
}

async function resolve(values: Record<string, string | boolean | undefined>): Promise<void> {
  const specPath = required(values, 'spec');
  const nowValue = values['now'];
  const now = typeof nowValue === 'string' ? new Date(nowValue) : new Date();
  if (Number.isNaN(now.getTime())) {
    throw new Error(`--now is not a timestamp: ${String(nowValue)}`);
  }

  if (values.kind === 'trend') {
    const trendsPath = required(values, 'trends');
    const raw = JSON.parse(await readFile(specPath, 'utf8')) as Partial<TrendMarketSpec>;
    const spec = trendSpecFromFile(raw);
    const signed = await readSignedTrendEpochFile(trendsPath);
    const result = resolveTrendMarket(spec, signed, now);
    if (!result.ok) {
      process.stderr.write(`not settled: ${result.error.kind}: ${result.error.message}\n`);
      process.exitCode = 1;
      return;
    }
    await emitResolution(
      values,
      `${JSON.stringify(result.resolution, null, 2)}\n`,
      result.resolution.outcome,
    );
    return;
  }

  const snapshotPath = required(values, 'snapshot');
  const raw = JSON.parse(await readFile(specPath, 'utf8')) as Partial<MarketSpec>;
  const spec = specFromFile(raw);
  const signed = await readSignedSnapshot(snapshotPath);
  const result = resolveMarket(spec, signed, now);
  if (!result.ok) {
    process.stderr.write(`not settled: ${result.error.kind}: ${result.error.message}\n`);
    process.exitCode = 1;
    return;
  }
  await emitResolution(
    values,
    `${JSON.stringify(result.resolution, null, 2)}\n`,
    result.resolution.outcome,
  );
}

function parseVaultValues(rest: string[]): Record<string, string | boolean | undefined> {
  const { values } = parseArgs({
    args: rest,
    options: {
      name: { type: 'string' },
      kind: { type: 'string' },
      spec: { type: 'string' },
      snapshot: { type: 'string' },
      trends: { type: 'string' },
      now: { type: 'string' },
      vault: { type: 'string' },
      side: { type: 'string' },
      amount: { type: 'string' },
      resolver: { type: 'string' },
      'commit-secs': { type: 'string' },
      'market-secs': { type: 'string' },
      'min-total': { type: 'string' },
      'lp-bps': { type: 'string' },
      registry: { type: 'string' },
      out: { type: 'string' },
    },
    allowPositionals: false,
  });
  return values;
}

/**
 * Reads every registered vault and writes the file the site's dashboard shows.
 *
 * One unreadable vault is written as a row with its error, not as a failed file:
 * a single bad address must not blank the page, and the row is the report.
 */
async function writeVaultState(
  values: Record<string, string | boolean | undefined>,
): Promise<void> {
  const registryPath = optional(values, 'registry') ?? '../markets/vaults.json';
  const outPath = optional(values, 'out') ?? '../markets/vault-state.json';
  const raw: unknown = JSON.parse(await readFile(registryPath, 'utf8'));
  const entries = parseVaultRegistry(raw);
  const config = chainConfigFromEnv(process.env);
  const document = await vaultDocument(
    entries,
    (entry) => readVaultState(config, entry.vault),
    { checkedAt: new Date().toISOString(), rpcUrl: config.rpcUrl, programId: config.programId },
    Math.floor(Date.now() / 1000),
  );
  await writeFile(outPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const read = document.vaults.filter((vault) => vault.state !== null).length;
  process.stdout.write(`wrote ${document.vaults.length} vaults to ${outPath}: ${read} read\n`);
}

/**
 * Runs one bet vault step.
 *
 * Every step is a single on-chain instruction, so this stays a thin command: the
 * settlement decision itself is made by `resolve` and reused here.
 */
async function vaultStep(
  command: string,
  values: Record<string, string | boolean | undefined>,
): Promise<void> {
  if (command === 'vault-state') {
    await writeVaultState(values);
    return;
  }
  if (command === 'vault-open') {
    const resolver = optional(values, 'resolver');
    const vault = await createVaultOnChain(chainConfigFromEnv(process.env), {
      name: required(values, 'name'),
      commitDurationSecs: Number(required(values, 'commit-secs')),
      marketDurationSecs: Number(required(values, 'market-secs')),
      minTotalUsdc: Number(required(values, 'min-total')),
      lpBps: Number(values['lp-bps'] ?? 5000),
      ...(resolver === undefined ? {} : { resolver }),
    });
    process.stdout.write(`${JSON.stringify(vault, null, 2)}\n`);
    return;
  }
  const vault = required(values, 'vault');
  const config = chainConfigFromEnv(process.env);
  const action = VAULT_ACTIONS[command];
  if (action === undefined) {
    throw new Error(`unknown vault step: ${command}`);
  }
  const result = await action(config, vault, values);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

/** One on-chain call, taking the vault it acts on and the parsed flags. */
type VaultAction = (
  config: ReturnType<typeof chainConfigFromEnv>,
  vault: string,
  values: Record<string, string | boolean | undefined>,
) => Promise<unknown>;

function sideFrom(values: Record<string, string | boolean | undefined>): 'yes' | 'no' {
  const side = required(values, 'side');
  if (side !== 'yes' && side !== 'no') {
    throw new ChainError('chain-input', '--side must be yes or no');
  }
  return side;
}

const VAULT_ACTIONS: Record<string, VaultAction | undefined> = {
  'vault-bet': async (config, vault, values) => ({
    signature: await commitOnChain(
      config,
      vault,
      sideFrom(values),
      Number(required(values, 'amount')),
    ),
  }),
  'vault-launch': async (config, vault) => launchVaultOnChain(config, vault),
  'vault-resolve': async (config, vault, values) => {
    const specPath = optional(values, 'spec');
    const outcome = specPath === undefined ? sideFrom(values) : await outcomeFromSnapshot(values, specPath);
    return { outcome, signature: await resolveVaultOnChain(config, vault, outcome) };
  },
  'vault-settle': async (config, vault) => ({
    signature: await settleVaultOnChain(config, vault),
  }),
  'vault-claim': async (config, vault) => ({
    signature: await claimBetOnChain(config, vault),
  }),
};

/** The settlement decision alone, so vault resolution cannot disagree with it. */
async function outcomeFromSnapshot(
  values: Record<string, string | boolean | undefined>,
  specPath: string,
): Promise<'yes' | 'no'> {
  const nowValue = values['now'];
  const now = typeof nowValue === 'string' ? new Date(nowValue) : new Date();
  if (Number.isNaN(now.getTime())) {
    throw new Error(`--now is not a timestamp: ${String(nowValue)}`);
  }
  if (values.kind === 'trend') {
    const trendsPath = required(values, 'trends');
    const raw = JSON.parse(await readFile(specPath, 'utf8')) as Partial<TrendMarketSpec>;
    const result = resolveTrendMarket(
      trendSpecFromFile(raw),
      await readSignedTrendEpochFile(trendsPath),
      now,
    );
    if (!result.ok) {
      throw new Error(`not settled: ${result.error.kind}: ${result.error.message}`);
    }
    return result.resolution.outcome;
  }
  const snapshotPath = required(values, 'snapshot');
  const raw = JSON.parse(await readFile(specPath, 'utf8')) as Partial<MarketSpec>;
  const result = resolveMarket(specFromFile(raw), await readSignedSnapshot(snapshotPath), now);
  if (!result.ok) {
    throw new Error(`not settled: ${result.error.kind}: ${result.error.message}`);
  }
  return result.resolution.outcome;
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const rest = process.argv.slice(3);
  if (command !== undefined && command.startsWith('vault-')) {
    await vaultStep(command, parseVaultValues(rest));
    return;
  }
  if (command === 'create') {
    const { values } = parseArgs({
      args: rest,
      options: {
        kind: { type: 'string' },
        definition: { type: 'string', default: ACTIVE_DEFINITION_ID },
        'definition-sha256': { type: 'string' },
        signer: { type: 'string' },
        threshold: { type: 'string' },
        comparison: { type: 'string' },
        day: { type: 'string' },
        entity: { type: 'string' },
        article: { type: 'string' },
        topic: { type: 'string' },
        'min-views': { type: 'string' },
        'min-baseline-days': { type: 'string' },
        'min-confidence': { type: 'string' },
        'created-at': { type: 'string', default: new Date().toISOString() },
        'on-chain': { type: 'boolean', default: false },
        'duration-secs': { type: 'string' },
        'initial-price-bps': { type: 'string' },
        'deposit-usdc': { type: 'string' },
      },
      allowPositionals: false,
    });
    await create(values);
    return;
  }
  if (command === 'resolve') {
    const { values } = parseArgs({
      args: rest,
      options: {
        kind: { type: 'string' },
        spec: { type: 'string' },
        snapshot: { type: 'string' },
        trends: { type: 'string' },
        now: { type: 'string' },
        out: { type: 'string' },
        'on-chain': { type: 'boolean', default: false },
        market: { type: 'string' },
      },
      allowPositionals: false,
    });
    await resolve(values);
    return;
  }
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  if (
    error instanceof MarketError ||
    error instanceof SnapshotReadError ||
    error instanceof ChainError ||
    error instanceof TrendMarketError ||
    error instanceof TrendEpochReadError
  ) {
    process.stderr.write(`${error.kind}: ${error.message}\n`);
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 1;
});
