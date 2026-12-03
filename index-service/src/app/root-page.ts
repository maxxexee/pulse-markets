import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

/** References that already resolve from any page: absolute, in-page or a scheme. */
const RESOLVES_ANYWHERE = /^(?:[/#]|[a-z][a-z0-9+.-]*:)/i;

/**
 * Resolves a reference the hero made against app/, the directory it is
 * published from, so the same markup can be served from the root.
 */
function rebase(ref: string): string {
  if (ref === '' || RESOLVES_ANYWHERE.test(ref)) return ref;
  const resolved = posix.normalize(posix.join('/app', ref));
  // The hero's own links point at itself; at the root that is the root.
  return resolved === '/app/index.html' ? '/' : resolved;
}

/**
 * Rewrites the page's relative references, in attributes, in its form target
 * and in its inline styles, to the paths they name from the root.
 */
function rebaseReferences(page: string): string {
  return page
    .replace(/\b(src|href|action)=(["'])([^"']+)\2/g, (whole, name: string, quote: string, ref: string) => {
      const next = rebase(ref);
      return next === ref ? whole : `${name}=${quote}${next}${quote}`;
    })
    .replace(/url\((["']?)([^"')]+)\1\)/g, (whole, quote: string, ref: string) => {
      const next = rebase(ref);
      return next === ref ? whole : `url(${quote}${next}${quote})`;
    });
}

/**
 * The hero page as the domain's root serves it.
 *
 * The source is app/index.html, published beside the files it loads, so every
 * relative reference is resolved there and written out absolute. The copy at
 * /app/ keeps the source markup, and both name the root as their canonical,
 * so the old path stays an alias for links that still use it.
 */
export async function rootPage(appDir: string): Promise<string> {
  return rebaseReferences(await readFile(join(appDir, 'index.html'), 'utf8'));
}
