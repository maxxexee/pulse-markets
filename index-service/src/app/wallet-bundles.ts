import { join } from 'node:path';
import { build } from 'esbuild';

/**
 * The wallet signer the dashboard loads.
 *
 * The service builds the transaction; this bundle only hands it to the injected
 * wallet, sends it, and waits for devnet. It is generated beside the page.
 */
/** Builds the self-custody signer the dashboard loads. */
export async function buildWalletSign(appDir: string, repoRoot: string): Promise<void> {
  await build({
    entryPoints: [join(repoRoot, 'index-service', 'public', 'wallet-sign.ts')],
    outfile: join(appDir, 'dashboard', 'wallet-sign.js'),
    bundle: true,
    format: 'iife',
    globalName: 'PulseSign',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    logLevel: 'silent',
  });
}
