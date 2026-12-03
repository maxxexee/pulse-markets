import { isValidDay } from '@pulse/index-core/dates.ts';
import { verifyChain, verifyTrends } from '../app/report-commands.ts';
import { verifyDay } from '../app/verify.ts';
import { SNAPSHOTS_DIR } from './paths.ts';

/**
 * Rebuilds one published day and reports where it disagrees.
 *
 * A third party can run the same check against the public snapshot and the URLs
 * recorded in it, which is the point of publishing both.
 */
export async function runVerify(day: string): Promise<void> {
  if (!isValidDay(day)) {
    throw new Error(`invalid --day: ${day}`);
  }
  const result = await verifyDay(SNAPSHOTS_DIR, day);
  const line = `verify ${result.status}: ${result.detail}`;
  if (result.status === 'verified') {
    console.log(line);
    return;
  }
  console.error(line);
  for (const difference of result.differences) {
    console.error(
      `  ${difference.scope}: published ${difference.published}, ` +
        `recomputed ${difference.recomputed}`,
    );
  }
  process.exitCode = 1;
}

/** Checks one signed trend epoch, or the newest when no day is given. */
export async function runVerifyTrends(day: string | undefined): Promise<void> {
  await verifyTrends(SNAPSHOTS_DIR, day);
}

/** Checks that every published trend epoch commits to its predecessor. */
export async function runVerifyChain(): Promise<void> {
  await verifyChain(SNAPSHOTS_DIR);
}
