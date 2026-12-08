import { join, resolve } from 'node:path';

/** The index service directory, two levels above `src/cli`. */
export const SERVICE_ROOT = resolve(import.meta.dirname, '..', '..');
export const REPO_ROOT = resolve(SERVICE_ROOT, '..');
export const SNAPSHOTS_DIR = process.env.PULSE_SNAPSHOTS_DIR ?? join(SERVICE_ROOT, 'snapshots');
export const DEFINITIONS_DIR = join(SERVICE_ROOT, 'definitions');
export const KEY_PATH = process.env.PULSE_KEY_PATH ?? join(SERVICE_ROOT, '.keys', 'index-signer.pem');
export const PUBLIC_DIR = join(SERVICE_ROOT, 'public');
export const MARKETS_DIR = join(REPO_ROOT, 'markets');
export const APP_DIR = join(REPO_ROOT, 'app');
export const TAPE_PATH = join(SERVICE_ROOT, 'data', 'tape.jsonl');
/** Hourly news counts, kept across restarts so the baseline survives one. */
export const NEWS_PATH = process.env.PULSE_NEWS_PATH ?? join(SERVICE_ROOT, 'data', 'news-buckets.jsonl');
/** Daily search-interest readings, kept across restarts to spare the quota. */
export const TRENDS_PATH = process.env.PULSE_TRENDS_PATH ?? join(SERVICE_ROOT, 'data', 'trends.jsonl');
/** Three-hour Monid social samples, kept across restarts to spare the quota. */
export const SOCIAL_PATH = process.env.PULSE_SOCIAL_PATH ?? join(SERVICE_ROOT, 'data', 'social.jsonl');
/** Signed-in X cookies from `scripts/x-login.mjs`. Gitignored, mode 0600. */
export const X_SESSION_PATH = process.env.PULSE_X_SESSION_PATH ?? join(SERVICE_ROOT, '.x-session.json');
/** Resolved X GraphQL operation id, refreshed daily. */
export const X_QUERY_CACHE_PATH = process.env.PULSE_X_QUERY_PATH ?? join(SERVICE_ROOT, 'data', 'x-query.json');
