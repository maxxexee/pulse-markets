import type { ParseArgsOptionsConfig } from 'node:util';

/**
 * Flags every command may receive; each command reads only the ones it uses.
 *
 * `satisfies` keeps the literal keys, which is what lets parseArgs type the
 * values it returns. An annotated type would collapse them to `{}`.
 */
export const COMMAND_OPTIONS = {
  day: { type: 'string' },
  'base-day': { type: 'string' },
  definition: { type: 'string' },
  id: { type: 'string' },
  days: { type: 'string' },
  port: { type: 'string' },
  'catch-up': { type: 'string' },
  'max-age-days': { type: 'string' },
  out: { type: 'string' },
  entity: { type: 'string' },
  tape: { type: 'string' },
  interval: { type: 'string' },
  watch: { type: 'boolean' },
  'no-sign': { type: 'boolean' },
  all: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean' },
} satisfies ParseArgsOptionsConfig;

/** Parsed flags, as the shared parser hands them to a command. */
export type CliValues = Readonly<Record<string, string | boolean | undefined>>;
