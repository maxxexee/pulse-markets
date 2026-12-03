import type { CliValues } from './args.ts';
import { DEFAULT_MAX_AGE_DAYS, readSnapshotHealth } from '../adapters/health.ts';
import { SNAPSHOTS_DIR } from './paths.ts';

/**
 * Prints whether the published index is current. Exits non-zero when it is not,
 * so a monitor can call this command without parsing anything.
 */
export async function runHealth(values: CliValues): Promise<void> {
  const maxAgeDays =
    values['max-age-days'] === undefined ? DEFAULT_MAX_AGE_DAYS : Number(values['max-age-days']);
  const report = await readSnapshotHealth({ snapshotsDir: SNAPSHOTS_DIR, maxAgeDays });
  const summary =
    `health ${report.status}: ${report.detail}` +
    (report.indexScore === null ? '' : `, index ${report.indexScore}`) +
    (report.coverageRatio === null ? '' : `, coverage ${report.coverageRatio}`);
  if (report.status === 'ok') {
    console.log(summary);
    return;
  }
  console.error(summary);
  process.exitCode = 1;
}
