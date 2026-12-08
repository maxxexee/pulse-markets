import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import type { EntityDefinition } from '../config/entities.ts';
import { AUTH_CLIENT_SOURCE } from './auth-bundle.ts';
import { dashboardData } from './dashboard-data.ts';
import { rejectionsPayload } from './discovery.ts';
import { basketPayload, historyPayload, marketsPayload } from './payloads.ts';
import { publishedArtifacts } from './published-artifacts.ts';
import { rootPage } from './root-page.ts';
import { readTapeHistory, readTapeTicks } from './tape.ts';
import { trendsPayload } from './trends.ts';

export interface ExportOptions {
  readonly outDir: string;
  readonly publicDir: string;
  readonly appDir: string;
  readonly snapshotsDir: string;
  readonly marketsDir: string;
  readonly docsDir: string;
  readonly basket: readonly EntityDefinition[];
  /** JSONL written by `pulse tape`; absent means the tape is not published. */
  readonly tapeFile?: string;
}

/** Signed snapshots already on disk, oldest first. */
async function publishedDays(snapshotsDir: string): Promise<readonly string[]> {
  try {
    const names = await readdir(snapshotsDir);
    return names
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .map((name) => name.slice(0, 10))
      .sort();
  } catch {
    return [];
  }
}

/** Days that already have a signed trend epoch, oldest first. */
async function publishedTrendDays(snapshotsDir: string): Promise<readonly string[]> {
  try {
    const names = await readdir(join(snapshotsDir, 'trends'));
    return names
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .map((name) => name.slice(0, 10))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Files of the marketing and markets app, published under /app/. Subdirectories hold the
 * signed-in dashboard and the assets it loads, so the walk has to go deeper than one level.
 */
async function appFiles(
  appDir: string,
  prefix = 'app',
): Promise<ReadonlyArray<readonly [string, string | Uint8Array]>> {
  let entries;
  try {
    entries = (await readdir(appDir, { withFileTypes: true }))
      // The auth source ships as a bundle, so publishing it would only add a file
      // the page cannot load.
      .filter((entry) => !entry.name.startsWith('.') && entry.name !== AUTH_CLIENT_SOURCE)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
  const files: Array<readonly [string, string | Uint8Array]> = [];
  for (const entry of entries) {
    const path = join(appDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await appFiles(path, `${prefix}/${entry.name}`)));
      continue;
    }
    files.push([`${prefix}/${entry.name}`, await readFile(path)]);
  }
  return files;
}

/** Assets a file host caches by URL, rather than revalidating every time. */
const VERSIONED_EXTENSIONS = ['.js', '.css'];

/**
 * Pages also published under their own directory, so /markets and /orderbook
 * resolve. The host answers a path it has no file for with the hero and a 200,
 * so a missing copy is invisible rather than a 404.
 */
const DIRECTORY_PAGES = ['markets.html', 'orderbook.html', 'verify.html'];

function digestOf(body: string | Uint8Array): string {
  const hash = createHash('sha256');
  hash.update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
  return hash.digest('hex').slice(0, 10);
}

/**
 * Resolves a reference against the file that made it, or null. A root-absolute
 * reference names a published file from the output root, so it is resolved
 * there rather than under the page's own directory.
 */
function resolveRef(fromPath: string, ref: string): string | null {
  const clean = ref.split('?')[0]?.split('#')[0] ?? '';
  if (clean === '' || clean.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;
  if (!VERSIONED_EXTENSIONS.some((extension) => clean.endsWith(extension))) return null;
  if (clean.startsWith('/')) return posix.normalize(clean.slice(1));
  return posix.normalize(posix.join(posix.dirname(fromPath), clean));
}

/**
 * Stamps every reference to a published script or stylesheet with that file's own
 * digest.
 *
 * The host caches these paths as immutable for a year and nothing purges them on
 * deploy, so a rebuilt file would keep serving the old bytes from the edge. The
 * digest changes the URL with the content, which keeps them in step without
 * renaming anything.
 */
function versionAssetReferences(files: Map<string, string | Uint8Array>): void {
  const versions = new Map<string, string>();
  for (const [path, body] of files) {
    if (VERSIONED_EXTENSIONS.some((extension) => path.endsWith(extension))) {
      versions.set(path, digestOf(body));
    }
  }
  const stamp = (fromPath: string, ref: string): string => {
    if (ref.includes('?')) return ref;
    const version = versions.get(resolveRef(fromPath, ref) ?? '');
    return version === undefined ? ref : `${ref}?v=${version}`;
  };

  for (const [path, body] of files) {
    const isHtml = path.endsWith('.html');
    if (!isHtml && !path.endsWith('.js')) continue;
    // App files are read as bytes, so text has to come back out before the
    // references in them can be rewritten.
    const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
    if (isHtml) {
      files.set(
        path,
        text.replace(
          /\b(src|href)=(["'])([^"']+)\2/g,
          (whole, attribute: string, quote: string, ref: string) => {
            const stamped = stamp(path, ref);
            return stamped === ref ? whole : `${attribute}=${quote}${stamped}${quote}`;
          },
        ),
      );
    } else {
      files.set(
        path,
        text.replace(
          /(\bfrom\s*|\bimport\s*\(\s*)(["'])([^"']+)\2/g,
          (whole, lead: string, quote: string, ref: string) => {
            const stamped = stamp(path, ref);
            return stamped === ref ? whole : `${lead}${quote}${stamped}${quote}`;
          },
        ),
      );
    }
  }
}

/**
 * The pages served from the output root. The index page is published at /index/
 * because the root belongs to the hero's front door; its own links are
 * root-absolute, so the move is only this mapping.
 */
async function pageFiles(publicDir: string): Promise<Map<string, string>> {
  const pages = (await readdir(publicDir)).filter((name) => name.endsWith('.html')).sort();
  if (!pages.includes('index.html')) {
    throw new Error(`missing page: ${join(publicDir, 'index.html')}`);
  }
  const files = new Map<string, string>();
  for (const name of pages) {
    const target = name === 'index.html' ? 'index/index.html' : name;
    files.set(target, await readFile(join(publicDir, name), 'utf8'));
  }
  return files;
}

/**
 * Writes the site and every JSON route as static files.
 *
 * Every page asks for root-absolute paths, so one build serves both from the
 * server and from a plain file host. No route here does per-request work,
 * which is why the export cannot fall behind the server.
 */
export async function exportStatic(options: ExportOptions): Promise<number> {
  const files = new Map<string, string | Uint8Array>(await pageFiles(options.publicDir));
  // The index page is published from its own directory so /index/ resolves on
  // the host; every other page needs the same copy to do the same.
  for (const name of DIRECTORY_PAGES) {
    const page = files.get(name);
    if (typeof page === 'string') {
      files.set(`${name.replace(/\.html$/, '')}/index.html`, page);
    }
  }
  files.set('index.html', await rootPage(options.appDir));
  for (const [target, body] of await appFiles(options.appDir)) {
    files.set(target, body);
  }
  // The dashboard reads one generated script, so the export writes it from the
  // same snapshots it is publishing. Shipping the checked-in copy would let a
  // signed epoch go out beside a board that still shows an older day.
  files.set(
    'app/dashboard/pulse-data.js',
    await dashboardData({
      snapshotsDir: options.snapshotsDir,
      marketsDir: options.marketsDir,
      imagesDir: join(options.appDir, 'dashboard', 'images'),
    }),
  );
  // The dashboard reads this one script rather than the JSON routes, so it is
  // rebuilt from the snapshots on every export. A committed copy would only be
  // the day someone last ran the pipeline by hand.
  files.set(
    'app/dashboard/pulse-data.js',
    await dashboardData({
      snapshotsDir: options.snapshotsDir,
      marketsDir: options.marketsDir,
      imagesDir: join(options.appDir, 'dashboard', 'images'),
    }),
  );
  const snapshotsDir = options.snapshotsDir;
  files.set('api/basket', basketPayload(options.basket));
  files.set('api/markets', await marketsPayload(options.marketsDir));
  files.set('api/index/history', await historyPayload(snapshotsDir));
  files.set(
    'api/trends',
    await trendsPayload({ snapshotsDir, basket: options.basket }),
  );

  for (const day of await publishedDays(snapshotsDir)) {
    files.set(`api/index/snapshot/${day}`, await readFile(join(snapshotsDir, `${day}.json`), 'utf8'));
  }
  for (const day of await publishedTrendDays(snapshotsDir)) {
    files.set(
      `api/trend-epoch/${day}`,
      await readFile(join(snapshotsDir, 'trends', `${day}.json`), 'utf8'),
    );
    files.set(`api/trend-rejections/${day}`, await rejectionsPayload(snapshotsDir, day));
  }
  for (const [target, body] of await publishedArtifacts({
    snapshotsDir,
    docsDir: options.docsDir,
  })) {
    files.set(target, body);
  }
  const optional: ReadonlyArray<readonly [string, string]> = [
    ['api/trend-epoch/latest', 'trends/latest.json'],
    ['api/index/latest', 'latest.json'],
    ['api/social/latest', 'social.json'],
  ];
  for (const [target, name] of optional) {
    try {
      files.set(target, await readFile(join(snapshotsDir, name), 'utf8'));
    } catch {
      // No signed epoch or panel yet: the route stays absent rather than empty.
    }
  }

  // The tape is a live process, so its ticks travel as files: the dashboard asks
  // the same two routes from the dev server and from the host. A missing tape is
  // not an error, because the signed index is valid without it.
  if (options.tapeFile !== undefined) {
    const view = await readTapeTicks(options.tapeFile);
    if (view.ticks.length > 0) {
      files.set('api/tape/latest', JSON.stringify(view));
      for (const entry of view.ticks) {
        const history = await readTapeHistory(options.tapeFile, entry.tick.entityId);
        files.set(`api/tape/history/${entry.tick.entityId}`, JSON.stringify(history));
      }
    }
  }

  versionAssetReferences(files);

  for (const [path, body] of files) {
    const target = join(options.outDir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  return files.size;
}
