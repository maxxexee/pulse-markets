import { join, resolve } from 'node:path';
import { exportStatic } from '../app/export-site.ts';
import { ENTITY_BASKET } from '../config/entities.ts';
import { buildAppBundles } from './app-bundles.ts';
import type { CliValues } from './args.ts';
import { APP_DIR, MARKETS_DIR, PUBLIC_DIR, REPO_ROOT, SNAPSHOTS_DIR } from './paths.ts';

/** Writes the site and every JSON route as plain files under `--out DIR`. */
export async function runExport(values: CliValues): Promise<void> {
  await buildAppBundles();
  const out = values.out;
  if (typeof out !== 'string' || out.trim() === '') {
    throw new Error('--out DIR is required');
  }
  const written = await exportStatic({
    outDir: resolve(out),
    publicDir: PUBLIC_DIR,
    appDir: APP_DIR,
    snapshotsDir: SNAPSHOTS_DIR,
    marketsDir: MARKETS_DIR,
    docsDir: join(REPO_ROOT, 'docs'),
    basket: ENTITY_BASKET,
  });
  console.log(`exported ${written} files to ${resolve(out)}`);
}
