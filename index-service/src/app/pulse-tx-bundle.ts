import { join } from 'node:path';
import { build } from 'esbuild';

/** Bundled into the dashboard directory; generated, so it is not in git. */
export const PULSE_TX_BUNDLE = join('dashboard', 'pulse-tx.js');

/**
 * Bundles the transaction path for the browser.
 *
 * The page has to build the same instructions the resolver sends, with the
 * wallet as the signer. It cannot load the SDK's module graph, so this bundles
 * the four functions the page calls and nothing else. `platform: browser` picks
 * web3's browser build, which is the only one that runs without Node builtins.
 */
export async function buildPulseTx(appDir: string, repoRoot: string): Promise<void> {
  await build({
    entryPoints: [join(repoRoot, 'index-service', 'src', 'app', 'pulse-tx.ts')],
    outfile: join(appDir, PULSE_TX_BUNDLE),
    bundle: true,
    format: 'iife',
    globalName: 'PulseTx',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    logLevel: 'silent',
  });
}
