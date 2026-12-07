import { join } from 'node:path';
import { DEFAULT_MAX_AGE_DAYS } from '../adapters/health.ts';
import { startServer } from '../app/server.ts';
import { ENTITY_BASKET } from '../config/entities.ts';
import { buildAppBundles } from './app-bundles.ts';
import type { CliValues } from './args.ts';
import { APP_DIR, MARKETS_DIR, PUBLIC_DIR, REPO_ROOT, SNAPSHOTS_DIR, TAPE_PATH } from './paths.ts';

/** Serves the public index page, the app and the snapshot JSON until stopped. */
export async function runServe(values: CliValues): Promise<void> {
  await buildAppBundles();
  const maxAgeDays =
    values['max-age-days'] === undefined ? DEFAULT_MAX_AGE_DAYS : Number(values['max-age-days']);
  const port = Number(values.port ?? 8080);
  const tapeFile =
    typeof values.tape === 'string'
      ? values.tape
      : process.env.PULSE_TAPE_FILE?.trim() || TAPE_PATH;
  const server = await startServer({
    port,
    publicDir: PUBLIC_DIR,
    snapshotsDir: SNAPSHOTS_DIR,
    basket: ENTITY_BASKET,
    marketsDir: MARKETS_DIR,
    appDir: APP_DIR,
    docsDir: join(REPO_ROOT, 'docs'),
    tapeFile,
    maxAgeDays,
  });
  console.log(`serving on http://127.0.0.1:${port}`);
  await new Promise<void>((resolveStop) => {
    const stop = () => {
      server.close(() => resolveStop());
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
