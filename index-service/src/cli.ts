import { parseArgs } from 'node:util';
import { COMMAND_OPTIONS, type CliValues } from './cli/args.ts';
import { runBuild } from './cli/build-command.ts';
import { runCalibrate } from './cli/calibrate-command.ts';
import { discover } from './cli/discover-command.ts';
import { runExport } from './cli/export-command.ts';
import { runHealth } from './cli/health-command.ts';
import { runAnchor, runRegistryInit, runVerifyAnchor } from './cli/registry-command.ts';
import { runServe } from './cli/serve-command.ts';
import { defaultDay } from './cli/snapshots.ts';
import { runSocial } from './cli/social-command.ts';
import { runTape } from './cli/tape-command.ts';
import { USAGE } from './cli/usage.ts';
import { runVerify, runVerifyChain, runVerifyTrends } from './cli/verify-command.ts';

type CommandHandler = (values: CliValues) => Promise<void>;

/** The requested day, or the newest published one when the flag is omitted. */
async function dayOrLatest(values: CliValues): Promise<string> {
  return typeof values.day === 'string' ? values.day : defaultDay();
}

/** Every command name, mapped to the module that runs it. */
const COMMANDS: Readonly<Record<string, CommandHandler>> = {
  build: runBuild,
  calibrate: runCalibrate,
  discover: async (values) => discover(await dayOrLatest(values)),
  export: runExport,
  health: runHealth,
  anchor: runAnchor,
  'registry-init': async () => runRegistryInit(),
  'verify-anchor': runVerifyAnchor,
  serve: runServe,
  social: runSocial,
  tape: runTape,
  verify: async (values) => runVerify(await dayOrLatest(values)),
  'verify-trends': async (values) =>
    runVerifyTrends(typeof values.day === 'string' ? values.day : undefined),
  'verify-chain': async () => runVerifyChain(),
};

export async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: COMMAND_OPTIONS,
  });
  const command = positionals[0];
  if (values.help === true || command === undefined) {
    console.log(USAGE);
    return;
  }
  const handler = COMMANDS[command];
  if (handler === undefined) {
    throw new Error(`unknown command: ${command}\n\n${USAGE}`);
  }
  await handler(values);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
