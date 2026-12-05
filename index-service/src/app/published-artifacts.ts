import { join } from 'node:path';
import { DISCOVERY_V1 } from '@pulse/index-core/discovery.ts';
import { PublicKey } from '@solana/web3.js';
import { dayAddress } from '../adapters/registry-codec.ts';
import { methodologyPayloads } from './methodology.ts';
import { coveragePayload } from './trend-coverage.ts';
import { chainManifest, verifyTrendChain } from './trend-epoch.ts';

export interface ArtifactContext {
  readonly snapshotsDir: string;
  /** Directory of the published docs, normally docs/ at the repo root. */
  readonly docsDir: string;
}

/** Content types for the artifacts that are not JSON. */
export const ARTIFACT_TYPES: Readonly<Record<string, string>> = {
  'api/methodology-changelog': 'text/markdown; charset=utf-8',
};

/**
 * Files published beside the signed documents, keyed by the path they serve at.
 *
 * One builder for both the file export and the server, because a settlement
 * contract that differs between the host that proves it and the host that serves
 * it is not a contract. A missing changelog throws rather than publishing rules
 * with no history.
 */
export async function publishedArtifacts(ctx: ArtifactContext): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const chain = await verifyTrendChain(ctx.snapshotsDir);
  if (chain.days.length > 0) {
    files.set('api/trend-epoch/chain', chainManifest(chain, anchorAddresses(chain.days)));
    files.set('api/trend-coverage', await coveragePayload(ctx.snapshotsDir));
  }
  const methodology = await methodologyPayloads(
    DISCOVERY_V1,
    join(ctx.docsDir, 'methodology-changelog.md'),
  );
  files.set('api/methodology', JSON.stringify(methodology.document, null, 2));
  files.set('api/methodology-changelog', methodology.changelog);
  return files;
}

/**
 * Account per published day, when the registry program is configured.
 *
 * Exporting before the program is deployed leaves the manifest unchanged rather
 * than publishing addresses that would point at a program nobody can call.
 */
function anchorAddresses(
  days: readonly { readonly day: string }[],
): ReadonlyMap<string, string> {
  const programIdText = process.env.PULSE_REGISTRY_PROGRAM_ID?.trim();
  if (programIdText === undefined || programIdText === '') return new Map();
  let programId: PublicKey;
  try {
    programId = new PublicKey(programIdText);
  } catch {
    throw new Error(`PULSE_REGISTRY_PROGRAM_ID is not a Solana address: ${programIdText}`);
  }
  return new Map(
    days.map((day) => [day.day, dayAddress(programId, day.day).toBase58()]),
  );
}
