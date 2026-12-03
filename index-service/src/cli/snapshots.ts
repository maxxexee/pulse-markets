import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { addDays, toDay } from '@pulse/index-core/dates.ts';
import type { IndexSnapshot } from '@pulse/index-core/snapshot.ts';
import { SNAPSHOTS_DIR } from './paths.ts';

/** Reads a JSON file, or null when it is absent or unreadable. */
export async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Days that already have a published snapshot, oldest first. */
export async function publishedDays(): Promise<readonly string[]> {
  try {
    const names = await readdir(SNAPSHOTS_DIR);
    return names
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .map((name) => name.slice(0, 10))
      .sort();
  } catch {
    return [];
  }
}

/** The newest published day, or yesterday when nothing is published yet. */
export async function defaultDay(): Promise<string> {
  return (await publishedDays()).at(-1) ?? addDays(toDay(new Date()), -1);
}

/**
 * Reads the snapshot for the momentum reference day, if it was published.
 *
 * Missing history is normal (a fresh deployment, a skipped day), so this
 * returns null and the build publishes null momentum instead of failing.
 */
export async function loadReference(day: string): Promise<IndexSnapshot | null> {
  try {
    const raw = await readFile(join(SNAPSHOTS_DIR, `${day}.json`), 'utf8');
    const parsed = JSON.parse(raw) as { snapshot?: IndexSnapshot };
    return parsed.snapshot ?? null;
  } catch {
    return null;
  }
}
