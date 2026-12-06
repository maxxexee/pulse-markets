import { join } from 'node:path';
import { build } from 'esbuild';

/**
 * The verifier the public verify page loads.
 *
 * It checks the index fingerprint and Ed25519 signature in the browser, so the
 * page no longer depends on a reader running the CLI.
 */
export async function buildVerifyBrowser(appDir: string, repoRoot: string): Promise<void> {
  await build({
    entryPoints: [join(repoRoot, 'index-service', 'public', 'verify-browser.ts')],
    outfile: join(appDir, 'verify-browser.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    logLevel: 'silent',
  });
}
