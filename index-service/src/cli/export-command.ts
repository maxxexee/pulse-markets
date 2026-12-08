import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { exportStatic } from '../app/export-site.ts';
import { ENTITY_BASKET } from '../config/entities.ts';
import { buildAppBundles } from './app-bundles.ts';
import type { CliValues } from './args.ts';
import { APP_DIR, MARKETS_DIR, PUBLIC_DIR, REPO_ROOT, SNAPSHOTS_DIR, TAPE_PATH } from './paths.ts';

/**
 * Writes the identity of this export. A commit alone cannot tell two deploys of
 * the same code apart, so `builtAt` is the nonce a deploy check compares.
 */
async function writeBuildMarker(outDir: string): Promise<void> {
  let epochDay: string | null = null;
  try {
    const latest = JSON.parse(await readFile(join(SNAPSHOTS_DIR, 'latest.json'), 'utf8')) as {
      snapshot?: { epochDay?: unknown };
    };
    if (typeof latest.snapshot?.epochDay === 'string') {
      epochDay = latest.snapshot.epochDay;
    }
  } catch {
    // A code-only export has no signed snapshot. The marker still identifies it.
  }
  const marker = {
    schema: 'pulse.build/1',
    commit: process.env.GITHUB_SHA ?? 'local',
    builtAt: new Date().toISOString(),
    epochDay,
  };
  const target = join(outDir, 'api', 'build.json');
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(marker, null, 2));
}

/** Writes the site and every JSON route as plain files under `--out DIR`. */
export async function runExport(values: CliValues): Promise<void> {
  await buildAppBundles();
  const out = values.out;
  if (typeof out !== 'string' || out.trim() === '') {
    throw new Error('--out DIR is required');
  }
  const outDir = resolve(out);
  const written = await exportStatic({
    outDir,
    publicDir: PUBLIC_DIR,
    appDir: APP_DIR,
    snapshotsDir: SNAPSHOTS_DIR,
    marketsDir: MARKETS_DIR,
    docsDir: join(REPO_ROOT, 'docs'),
    basket: ENTITY_BASKET,
    tapeFile: TAPE_PATH,
  });
  await writeBuildMarker(outDir);
  console.log(`exported ${written} files and the build marker to ${outDir}`);
}
