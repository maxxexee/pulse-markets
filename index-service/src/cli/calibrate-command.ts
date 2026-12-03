import { addDays, toDay } from '@pulse/index-core/dates.ts';
import { calibrate } from '../app/calibrate.ts';
import { ACTIVE_DEFINITION_ID, CALIBRATION_DAYS } from '../config/index-definition.ts';
import type { CliValues } from './args.ts';

/** Derives anchors and weights from a base period and writes the definition. */
export async function runCalibrate(values: CliValues): Promise<void> {
  const id = typeof values.id === 'string' ? values.id : ACTIVE_DEFINITION_ID;
  const baseDay =
    typeof values['base-day'] === 'string'
      ? values['base-day']
      : addDays(toDay(new Date()), -1);
  const days = values.days === undefined ? CALIBRATION_DAYS : Number(values.days);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(`invalid --days: ${values.days}`);
  }
  await calibrate(id, baseDay, days);
}
