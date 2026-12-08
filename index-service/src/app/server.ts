import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { EntityDefinition } from '../config/entities.ts';
import { DEFAULT_MAX_AGE_DAYS, readSnapshotHealth } from '../adapters/health.ts';
import { basketPayload, historyPayload, marketsPayload } from './payloads.ts';
import { trendsPayload } from './trends.ts';
import { rejectionsPayload } from './discovery.ts';
import { readTapeHistory, readTapeTicks } from './tape.ts';
import { ARTIFACT_TYPES, publishedArtifacts } from './published-artifacts.ts';
import { rootPage } from './root-page.ts';
import { isValidDay } from '@pulse/index-core/dates.ts';
import { isHealthy } from '@pulse/index-core/health.ts';

export interface ServerOptions {
  readonly port: number;
  readonly publicDir: string;
  readonly snapshotsDir: string;
  readonly basket: readonly EntityDefinition[];
  /** Directory of published market specs, normally markets/ at the repo root. */
  readonly marketsDir: string;
  /** Directory of the landing page, served under /app/ for local checks. */
  readonly appDir: string;
  /** Directory of published docs, for the methodology contract. */
  readonly docsDir?: string;
  /** JSONL written by `pulse tape --watch`; absent disables the tape route. */
  readonly tapeFile?: string;
  /** Days of lag tolerated before /api/health reports stale. */
  readonly maxAgeDays?: number;
}

interface RouteResult {
  readonly status: number;
  readonly body: string | Uint8Array;
  readonly contentType: string;
  /** Extra response headers, used by the tape routes when they are served cross-origin. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Types the landing page ships. Anything else is served as HTML, never guessed. */
const APP_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
};

/**
 * Serves the landing page's own files, including the dashboard under its own directory.
 * Every segment is restricted to a bare name, so a request cannot walk out of the app.
 */
async function readAppFile(name: string, appDir: string): Promise<RouteResult> {
  if (name === '' || name.endsWith('/')) {
    return readAppFile(`${name}index.html`, appDir);
  }
  const segments = name.split('/');
  const safe = segments.every(
    (segment) => segment !== '.' && segment !== '..' && /^[A-Za-z0-9._-]+$/.test(segment),
  );
  if (!safe) {
    return json(404, JSON.stringify({ error: 'not-found' }));
  }
  const type = APP_TYPES[extname(name)] ?? 'text/html; charset=utf-8';
  try {
    return { status: 200, body: await readFile(join(appDir, name)), contentType: type };
  } catch {
    return json(404, JSON.stringify({ error: 'not-found' }));
  }
}

/** URL path to the page file it renders. */
const PAGES: Readonly<Record<string, string>> = {
  '/index': 'index.html',
  '/index/': 'index.html',
  '/markets': 'markets.html',
  '/markets/': 'markets.html',
  '/markets.html': 'markets.html',
  '/orderbook': 'orderbook.html',
  '/orderbook/': 'orderbook.html',
  '/orderbook.html': 'orderbook.html',
  '/verify': 'verify.html',
  '/verify/': 'verify.html',
  '/verify.html': 'verify.html',
};

const JSON_TYPE = 'application/json; charset=utf-8';
const JSON_HEADERS = { 'content-type': JSON_TYPE, 'cache-control': 'no-store' };

function json(
  status: number,
  body: string,
  headers?: Readonly<Record<string, string>>,
): RouteResult {
  return { status, body, contentType: JSON_TYPE, ...(headers === undefined ? {} : { headers }) };
}

/**
 * The tape is the one feed a published page may read from another origin.
 *
 * The static site carries the ticks from its last publish, which is far older
 * than the wallet's freshness window. A live tape therefore has to be fetched
 * from wherever it runs, and that is a cross-origin read for every visitor.
 */
const TAPE_CORS = { 'access-control-allow-origin': '*' } as const;

async function readPublished(path: string): Promise<RouteResult> {
  try {
    return { status: 200, body: await readFile(path, 'utf8'), contentType: JSON_TYPE };
  } catch {
    return json(404, JSON.stringify({ error: 'not-found' }));
  }
}

/**
 * Serves the artifacts that are built from the signed record rather than read
 * straight off disk: the chain, the coverage inventory and the methodology.
 * Returns null for every other path, so the route table stays in one place.
 */
async function artifactRoute(
  pathname: string,
  options: ServerOptions,
): Promise<RouteResult | null> {
  if (options.docsDir === undefined) return null;
  if (
    pathname !== '/api/trend-epoch/chain' &&
    pathname !== '/api/trend-coverage' &&
    !pathname.startsWith('/api/methodology')
  ) {
    return null;
  }
  const files = await publishedArtifacts({
    snapshotsDir: options.snapshotsDir,
    docsDir: options.docsDir,
  });
  const key = pathname.slice(1);
  const body = files.get(key);
  if (body === undefined) {
    return json(404, JSON.stringify({ error: 'not-found' }));
  }
  return { status: 200, body, contentType: ARTIFACT_TYPES[key] ?? JSON_TYPE };
}

/** Resolves a pathname against the fixed route table. No filesystem paths from URLs. */
async function route(
  pathname: string,
  options: ServerOptions,
  basket: string,
): Promise<RouteResult> {
  // The root serves the hero with the same references the export publishes.
  if (pathname === '/' || pathname === '/index.html') {
    return { status: 200, body: await rootPage(options.appDir), contentType: 'text/html; charset=utf-8' };
  }
  if (pathname === '/api/index/latest') {
    return readPublished(join(options.snapshotsDir, 'latest.json'));
  }
  if (pathname.startsWith('/api/index/snapshot/')) {
    const day = decodeURIComponent(pathname.slice('/api/index/snapshot/'.length));
    if (!isValidDay(day)) {
      return json(400, JSON.stringify({ error: 'invalid-day' }));
    }
    return readPublished(join(options.snapshotsDir, `${day}.json`));
  }
  if (pathname === '/api/social/latest') {
    return readPublished(join(options.snapshotsDir, 'social.json'));
  }
  if (pathname === '/api/trend-epoch/latest') {
    return readPublished(join(options.snapshotsDir, 'trends', 'latest.json'));
  }
  const artifact = await artifactRoute(pathname, options);
  if (artifact !== null) {
    return artifact;
  }
  if (pathname.startsWith('/api/trend-rejections/')) {
    const day = decodeURIComponent(pathname.slice('/api/trend-rejections/'.length));
    if (!isValidDay(day)) {
      return json(400, JSON.stringify({ error: 'invalid-day' }));
    }
    return json(200, await rejectionsPayload(options.snapshotsDir, day));
  }
  if (pathname.startsWith('/api/trend-epoch/')) {
    const day = decodeURIComponent(pathname.slice('/api/trend-epoch/'.length));
    if (!isValidDay(day)) {
      return json(400, JSON.stringify({ error: 'invalid-day' }));
    }
    return readPublished(join(options.snapshotsDir, 'trends', `${day}.json`));
  }
  if (pathname === '/api/health') {
    const report = await readSnapshotHealth({
      snapshotsDir: options.snapshotsDir,
      maxAgeDays: options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS,
    });
    // 503 for anything that is not current: an uptime monitor should page on it.
    return json(isHealthy(report) ? 200 : 503, JSON.stringify(report));
  }
  if (pathname === '/api/basket') {
    return json(200, basket);
  }
  if (pathname === '/api/tape/latest' || pathname.startsWith('/api/tape/latest/')) {
    if (options.tapeFile === undefined) {
      return json(503, JSON.stringify({ error: 'tape-not-configured' }), TAPE_CORS);
    }
    const view = await readTapeTicks(options.tapeFile);
    if (view.ticks.length === 0) {
      return json(503, JSON.stringify({ error: 'tape-unavailable', checkedAt: view.checkedAt }), TAPE_CORS);
    }
    if (pathname === '/api/tape/latest') {
      return json(200, JSON.stringify(view), TAPE_CORS);
    }
    const entity = decodeURIComponent(pathname.slice('/api/tape/latest/'.length));
    if (!/^[a-z0-9-]+$/.test(entity)) {
      return json(400, JSON.stringify({ error: 'invalid-entity' }), TAPE_CORS);
    }
    const tick = view.ticks.find((entry) => entry.tick.entityId === entity);
    if (tick === undefined) {
      return json(404, JSON.stringify({ error: 'entity-not-on-tape' }), TAPE_CORS);
    }
    return json(
      200,
      JSON.stringify({ schema: view.schema, checkedAt: view.checkedAt, ticks: [tick] }),
      TAPE_CORS,
    );
  }
  if (pathname.startsWith('/api/tape/history/')) {
    if (options.tapeFile === undefined) {
      return json(503, JSON.stringify({ error: 'tape-not-configured' }), TAPE_CORS);
    }
    const entity = decodeURIComponent(pathname.slice('/api/tape/history/'.length));
    if (!/^[a-z0-9-]+$/.test(entity)) {
      return json(400, JSON.stringify({ error: 'invalid-entity' }), TAPE_CORS);
    }
    const history = await readTapeHistory(options.tapeFile, entity);
    return json(200, JSON.stringify(history), TAPE_CORS);
  }
  if (pathname === '/api/trends') {
    return json(200, await trendsPayload({ snapshotsDir: options.snapshotsDir, basket: options.basket }));
  }
  if (pathname.startsWith('/app/')) {
    return readAppFile(pathname.slice('/app/'.length), options.appDir);
  }
  if (pathname === '/api/markets') {
    return json(200, await marketsPayload(options.marketsDir));
  }
  if (pathname === '/api/index/history') {
    return json(200, await historyPayload(options.snapshotsDir));
  }
  const page = PAGES[pathname];
  if (page !== undefined) {
    try {
      const body = await readFile(join(options.publicDir, page));
      return { status: 200, body: body.toString('utf8'), contentType: 'text/html; charset=utf-8' };
    } catch {
      return json(500, JSON.stringify({ error: 'page-missing' }));
    }
  }
  return json(404, JSON.stringify({ error: 'not-found' }));
}

/**
 * Starts the public index server.
 *
 * The routes are a fixed table rather than a path join, so no request can reach
 * a file outside the two published directories. Every JSON response is
 * uncached, because a cached score would defeat the point of an oracle.
 */
export async function startServer(options: ServerOptions): Promise<Server> {
  const basket = basketPayload(options.basket);

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');

    if (request.method !== 'GET') {
      response.writeHead(405, JSON_HEADERS).end(JSON.stringify({ error: 'method-not-allowed' }));
      return;
    }

    const result = await route(url.pathname, options, basket);
    response
      .writeHead(result.status, {
        'content-type': result.contentType,
        'cache-control': 'no-store',
        ...(result.headers ?? {}),
      })
      .end(result.body);
  });

  await new Promise<void>((resolve) => server.listen(options.port, () => resolve()));
  return server;
}
