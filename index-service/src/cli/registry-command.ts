import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidDay } from '@pulse/index-core/dates.ts';
import {
  GENESIS_DIGEST,
  verifySignedTrendEpoch,
  type SignedTrendEpoch,
} from '@pulse/index-core/trend-epoch.ts';
import { PublicKey, type Connection, type Keypair } from '@solana/web3.js';

import {
  anchorDay,
  connectionFor,
  initializeRegistry,
  readDay,
  readRegistry,
} from '../adapters/registry.ts';
import {
  dayAddress,
  keypairFromPem,
  registryAddress,
  type AnchorDayInput,
  type DayAnchor,
  type RegistryState,
} from '../adapters/registry-codec.ts';
import { readSignedTrendEpoch, trendsDir } from '../app/trend-epoch.ts';
import type { CliValues } from './args.ts';
import { KEY_PATH, SNAPSHOTS_DIR } from './paths.ts';

const DEFAULT_EPOCH_BASE_URL = 'https://pulsemarkets.tech/api/trend-epoch';

interface AnchorConfig {
  readonly connection: Connection;
  readonly programId: PublicKey;
  readonly publisher: Keypair;
  readonly epochBaseUrl: string;
}

export async function runRegistryInit(): Promise<void> {
  const config = await configFromEnv();
  const existing = await readRegistry(config.connection, config.programId);
  if (existing !== null) {
    printRegistry(config.programId, existing);
    return;
  }
  const signature = await initializeRegistry(
    config.connection,
    config.programId,
    config.publisher,
  );
  console.log(
    `registry ${registryAddress(config.programId).toBase58()} initialized by ` +
      config.publisher.publicKey.toBase58(),
  );
  console.log(`signature ${signature}`);
}

/**
 * Writes every published day that is not onchain yet, oldest first.
 *
 * `--all` resumes from the registry tip rather than replaying the whole local
 * chain, so a run after a gap writes only the missing tail.
 */
export async function runAnchor(values: CliValues): Promise<void> {
  const config = await configFromEnv();
  let registry = await readRegistry(config.connection, config.programId);
  if (registry === null) {
    throw new Error(
      `registry ${registryAddress(config.programId).toBase58()} is not initialized; ` +
        'run registry-init first',
    );
  }
  if (registry.publisher !== config.publisher.publicKey.toBase58()) {
    throw new Error(
      `signing key ${config.publisher.publicKey.toBase58()} is not the registry publisher ` +
        registry.publisher,
    );
  }

  const days = await daysToAnchor(values, registry);
  if (days.length === 0) {
    console.log(`already anchored through ${registry.latestDay ?? 'nothing'}`);
    return;
  }

  for (const day of days) {
    const signed = await readEpoch(day);
    const input = anchorInputFor(day, signed, config.epochBaseUrl);
    const existing = await readDay(config.connection, config.programId, day);
    if (existing !== null) {
      assertSameAnchor(day, existing, input, signed.attestation.publicKey);
      console.log(`${day} already anchored at ${dayAddress(config.programId, day).toBase58()}`);
      registry = {
        publisher: registry.publisher,
        latestDay: existing.day,
        latestDigest: existing.payloadSha256,
      };
      continue;
    }

    assertNextLink(day, input, registry);
    const signature = await anchorDay(
      config.connection,
      config.programId,
      config.publisher,
      input,
    );
    console.log(
      `anchored ${day} ${dayAddress(config.programId, day).toBase58()} ${signature}`,
    );
    registry = {
      publisher: registry.publisher,
      latestDay: day,
      latestDigest: input.payloadSha256,
    };
  }
}

/** Checks the onchain records against the local epochs and the registry tip. */
export async function runVerifyAnchor(values: CliValues): Promise<void> {
  const config = await configFromEnv();
  const registry = await readRegistry(config.connection, config.programId);
  if (registry === null) {
    fail(`registry ${registryAddress(config.programId).toBase58()} is not initialized`);
    return;
  }

  const all = await trendDays();
  if (all.length === 0) {
    fail('no signed trend epochs found');
    return;
  }
  const days = verifyDays(values, all);
  const problems: string[] = [];
  for (const day of days) {
    let signed: SignedTrendEpoch;
    try {
      signed = await readEpoch(day);
    } catch (error) {
      problems.push(`${day}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const input = anchorInputFor(day, signed, config.epochBaseUrl);
    const onchain = await readDay(config.connection, config.programId, day);
    if (onchain === null) {
      problems.push(`${day}: no onchain record`);
      continue;
    }
    problems.push(
      ...anchorProblems(day, onchain, input, signed.attestation.publicKey),
    );
  }

  if (values.all === true) {
    const localLatest = all.at(-1);
    if (localLatest !== undefined && registry.latestDay !== localLatest) {
      problems.push(
        `registry tip is ${registry.latestDay ?? 'empty'}, local chain ends at ${localLatest}`,
      );
    }
  }

  if (problems.length > 0) {
    fail(`verify-anchor found ${problems.length} problem(s)`);
    for (const problem of problems) console.error(`  ${problem}`);
    return;
  }
  console.log(`verify-anchor ok: ${days.length} day(s), publisher ${registry.publisher}`);
}

async function configFromEnv(): Promise<AnchorConfig> {
  const rpcUrl = process.env.PULSE_RPC_URL?.trim();
  if (rpcUrl === undefined || rpcUrl === '') {
    throw new Error('PULSE_RPC_URL is not set');
  }
  const programIdText = process.env.PULSE_REGISTRY_PROGRAM_ID?.trim();
  if (programIdText === undefined || programIdText === '') {
    throw new Error('PULSE_REGISTRY_PROGRAM_ID is not set');
  }
  const programId = parsePublicKey(programIdText, 'PULSE_REGISTRY_PROGRAM_ID');
  const pem = await readFile(KEY_PATH, 'utf8');
  const configuredBase = process.env.PULSE_EPOCH_BASE_URL?.trim();
  return {
    connection: connectionFor(rpcUrl),
    programId,
    publisher: keypairFromPem(pem),
    epochBaseUrl: (configuredBase === undefined || configuredBase === ''
      ? DEFAULT_EPOCH_BASE_URL
      : configuredBase
    ).replace(/\/+$/, ''),
  };
}

function parsePublicKey(value: string, name: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${name} is not a Solana address: ${value}`);
  }
}

/** Published trend days, oldest first. `latest.json` is not a day. */
async function trendDays(): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(trendsDir(SNAPSHOTS_DIR));
  } catch {
    return [];
  }
  return names
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .map((name) => name.slice(0, 10))
    .sort();
}

async function readEpoch(day: string): Promise<SignedTrendEpoch> {
  const signed = await readSignedTrendEpoch(
    join(trendsDir(SNAPSHOTS_DIR), `${day}.json`),
  );
  if (signed === null) {
    throw new Error(`no signed trend epoch for ${day}`);
  }
  if (!verifySignedTrendEpoch(signed)) {
    throw new Error(`trend epoch ${day} does not verify`);
  }
  return signed;
}

function anchorInputFor(
  day: string,
  signed: SignedTrendEpoch,
  epochBaseUrl: string,
): AnchorDayInput {
  const prev = signed.trends.prevDigest;
  const prevDigest = prev === undefined || prev === GENESIS_DIGEST ? null : prev;
  return {
    day,
    payloadSha256: signed.attestation.payloadSha256,
    prevDigest,
    signature: signed.attestation.signature,
    uri: `${epochBaseUrl}/${day}`,
  };
}

async function daysToAnchor(
  values: CliValues,
  registry: RegistryState,
): Promise<string[]> {
  const all = await trendDays();
  if (all.length === 0) {
    throw new Error('no signed trend epochs found');
  }
  if (typeof values.day === 'string') {
    if (!isValidDay(values.day) || !all.includes(values.day)) {
      throw new Error(`no signed trend epoch for ${values.day}`);
    }
    return [values.day];
  }
  if (values.all !== true) {
    const latest = all.at(-1);
    if (latest === undefined) throw new Error('no signed trend epochs found');
    return [latest];
  }
  if (registry.latestDay === null) return all;
  const tip = all.indexOf(registry.latestDay);
  if (tip === -1) {
    throw new Error(
      `onchain tip ${registry.latestDay} is not in the local trend chain; ` +
        'refusing to anchor across a gap',
    );
  }
  return all.slice(tip + 1);
}

function verifyDays(values: CliValues, all: readonly string[]): string[] {
  if (typeof values.day === 'string') {
    if (!isValidDay(values.day) || !all.includes(values.day)) {
      throw new Error(`no signed trend epoch for ${values.day}`);
    }
    return [values.day];
  }
  if (values.all === true) return [...all];
  const latest = all.at(-1);
  if (latest === undefined) throw new Error('no signed trend epochs found');
  return [latest];
}

function assertNextLink(
  day: string,
  input: AnchorDayInput,
  registry: RegistryState,
): void {
  if (registry.latestDay === null) {
    if (input.prevDigest !== null) {
      throw new Error(
        `${day} commits to ${input.prevDigest}, but the onchain chain is empty; ` +
          'run anchor --all from the first published day',
      );
    }
    return;
  }
  if (input.prevDigest !== registry.latestDigest) {
    throw new Error(
      `${day} commits to ${input.prevDigest ?? 'nothing'}, but the onchain tip is ` +
        `${registry.latestDigest ?? 'nothing'}; refusing to anchor a gap`,
    );
  }
}

function assertSameAnchor(
  day: string,
  onchain: DayAnchor,
  expected: AnchorDayInput,
  signer: string,
): void {
  const problems = anchorProblems(day, onchain, expected, signer);
  if (problems.length > 0) {
    throw new Error(`onchain ${day} does not match the local epoch: ${problems.join('; ')}`);
  }
}

function anchorProblems(
  day: string,
  onchain: DayAnchor,
  expected: AnchorDayInput,
  signer: string,
): string[] {
  const problems: string[] = [];
  if (onchain.day !== day) problems.push(`record day is ${onchain.day}`);
  if (onchain.payloadSha256 !== expected.payloadSha256) {
    problems.push('payload hash differs');
  }
  if (onchain.prevDigest !== expected.prevDigest) problems.push('prev digest differs');
  if (onchain.signature !== expected.signature) problems.push('signature differs');
  if (onchain.signer !== signer) problems.push(`signer is ${onchain.signer}`);
  if (onchain.uri !== expected.uri) problems.push(`uri is ${onchain.uri}`);
  return problems;
}

function printRegistry(programId: PublicKey, registry: RegistryState): void {
  console.log(`registry ${registryAddress(programId).toBase58()}`);
  console.log(`publisher ${registry.publisher}`);
  console.log(
    `latest ${registry.latestDay ?? 'none'} ${registry.latestDigest ?? ''}`.trimEnd(),
  );
}

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}
