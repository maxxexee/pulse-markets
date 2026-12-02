import { join } from 'node:path';
import { build } from 'esbuild';

/** Bundled into the dashboard directory; generated, so it is not in git. */
export const PULSE_RULES_BUNDLE = join('dashboard', 'pulse-rules.js');

/**
 * Bundles the core creation rules for the browser.
 *
 * The dashboard refuses a duplicate pulse before it prints a command, and the
 * resolver refuses the same one before it sends a transaction. Both answers come
 * from one implementation, so the page loads this bundle of the core module
 * instead of a second copy of the checks that would drift with the first edit.
 *
 * The site is served as plain files, so there is no request time to resolve the
 * package's bare imports or its TypeScript.
 */
export async function buildPulseRules(appDir: string, repoRoot: string): Promise<void> {
  await build({
    entryPoints: [join(repoRoot, 'packages', 'index-core', 'src', 'pulse-creation.ts')],
    outfile: join(appDir, PULSE_RULES_BUNDLE),
    bundle: true,
    format: 'iife',
    globalName: 'PulseRules',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    logLevel: 'silent',
  });
}
