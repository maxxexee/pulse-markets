import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFeed, NEWS_MAX_ITEMS } from '../src/adapters/google-news.ts';

function feed(count: number, start = Date.parse('2026-12-07T13:10:00Z')): string {
  const items = Array.from({ length: count }, (_, index) => {
    const at = new Date(start + index * 60_000).toUTCString();
    return `<item><title>Story ${index}</title><pubDate>${at}</pubDate></item>`;
  }).join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>"Nvidia when:1h" - Google News</title>${items}</channel></rss>`;
}

test('counts the items and reads the span they cover', () => {
  const page = parseFeed(feed(3));
  assert.equal(page.count, 3);
  assert.equal(page.capped, false);
  assert.equal(page.oldest, '2026-12-07T13:10:00.000Z');
  assert.equal(page.newest, '2026-12-07T13:12:00.000Z');
});

test('an empty page is a real zero, not a failure', () => {
  assert.equal(parseFeed(feed(0)).count, 0);
  assert.equal(parseFeed(feed(0)).oldest, null);
});

test('a page at the feed cap is reported as a lower bound', () => {
  const page = parseFeed(feed(NEWS_MAX_ITEMS));
  assert.equal(page.count, NEWS_MAX_ITEMS);
  assert.equal(page.capped, true);
});

test('an HTML error page is malformed rather than an empty count', () => {
  assert.throws(() => parseFeed('<html><body>429</body></html>'), /not an RSS feed/);
});
