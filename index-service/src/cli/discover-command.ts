import { isValidDay } from '@pulse/index-core/dates.ts';
import { loadSignerIfPresent } from '../adapters/attestation.ts';
import { refreshDiscovery as refreshDiscoveryRecord } from '../app/discovery.ts';
import { publishTrendEpoch } from '../app/trend-epoch.ts';
import { ENTITY_BASKET } from '../config/entities.ts';
import { KEY_PATH, SNAPSHOTS_DIR } from './paths.ts';

/**
 * Finds what trended outside the basket for one day.
 *
 * Presentation only, so a failure is reported and the published epoch stands:
 * the page keeps showing measured basket trends rather than going dark.
 */
export async function discover(day: string): Promise<void> {
  if (!isValidDay(day)) {
    throw new Error(`invalid --day: ${day}`);
  }
  try {
    const record = await refreshDiscoveryRecord({
      day,
      basket: ENTITY_BASKET,
      snapshotsDir: SNAPSHOTS_DIR,
      log: (line) => console.log(line),
    });
    console.log(`discovery ${day}: ${record.entries.length} trending topics`);
    for (const entry of record.entries) {
      console.log(
        `  ${entry.topic.padEnd(30)} ${String(entry.views).padStart(8)} views` +
          `  +${entry.momentum}% over ${entry.baselineDays}d` +
          (entry.via === 'x' ? '  [X]' : ''),
      );
    }
    const signer = loadSignerIfPresent(KEY_PATH);
    if (signer === null) {
      console.log(`trend epoch not signed: no key at ${KEY_PATH}`);
      return;
    }
    // The index epoch is already published at this point. A signing problem here
    // must not fail the whole build, or the job would retry a day it cannot
    // publish again and leave the trend epoch missing anyway.
    try {
      const signed = await publishTrendEpoch({
        record,
        snapshotsDir: SNAPSHOTS_DIR,
        signer,
        now: new Date(),
      });
      console.log(`signed trend epoch by ${signed.attestation.publicKey}`);
      console.log(`trend payload sha256 ${signed.attestation.payloadSha256}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.log(`trend epoch not signed: ${detail}`);
    }
  } catch (error) {
    console.warn(
      `discovery skipped for ${day}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
