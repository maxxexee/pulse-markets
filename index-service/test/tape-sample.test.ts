import assert from 'node:assert/strict';
import test from 'node:test';
import {
  sampleEdits,
  samplePosts,
  type TapePost,
  type WikipediaEdit,
} from '../src/tape/sample.ts';

const NOW = new Date('2026-12-06T02:25:00.000Z');
const FETCHED = new Date('2026-12-06T02:24:30.000Z');

function post(overrides: Partial<TapePost> = {}): TapePost {
  return {
    id: '1',
    author: 'alice',
    authorId: 'did:alice',
    text: 'Elon Musk',
    createdAt: '2026-12-06T02:24:00.000Z',
    likes: 0,
    reposts: 0,
    replies: 0,
    quotes: 0,
    isRetweet: false,
    isPromoted: false,
    ...overrides,
  };
}

function postsBetween(count: number, startMs: number, endMs: number): TapePost[] {
  const span = Math.max(1, endMs - startMs);
  return Array.from({ length: count }, (_, index) => {
    const at = startMs + Math.round((index * span) / Math.max(1, count - 1));
    return post({
      id: `p${index}`,
      author: `u${index}`,
      authorId: `did:u${index}`,
      createdAt: new Date(at).toISOString(),
    });
  });
}

test('a full page that ends early is extrapolated to the five-minute window', () => {
  const start = Date.parse('2026-12-06T02:23:00.000Z');
  const end = Date.parse('2026-12-06T02:24:00.000Z');
  const sample = samplePosts({
    source: 'x',
    posts: postsBetween(20, start, end),
    now: NOW,
    windowSec: 300,
    pageSize: 20,
    matches: () => true,
    fetchedAt: FETCHED,
  });
  assert.equal(sample.rawCount, 20);
  assert.equal(sample.authors, 20);
  assert.equal(sample.spanSec, 60);
  assert.equal(sample.capped, true);
  // 20 posts over sixty seconds implies five times that over five minutes.
  assert.equal(sample.effectiveCount, 100);
  assert.equal(sample.ageSec, 30);
});

test('a short page is not extrapolated', () => {
  const sample = samplePosts({
    source: 'x',
    posts: postsBetween(5, Date.parse('2026-12-06T02:23:00Z'), Date.parse('2026-12-06T02:24:00Z')),
    now: NOW,
    windowSec: 300,
    pageSize: 20,
    matches: () => true,
    fetchedAt: FETCHED,
  });
  assert.equal(sample.rawCount, 5);
  assert.equal(sample.effectiveCount, 5);
  assert.equal(sample.capped, false);
});

test('many posts from two authors collapse to a small effective sample', () => {
  const start = Date.parse('2026-12-06T02:20:00.000Z');
  const end = Date.parse('2026-12-06T02:25:00.000Z');
  const posts = postsBetween(100, start, end).map((entry) => ({
    ...entry,
    author: entry.authorId === 'did:u0' ? 'bot-a' : 'bot-b',
    authorId: entry.authorId === 'did:u0' ? 'did:bot-a' : 'did:bot-b',
  }));
  const sample = samplePosts({
    source: 'bluesky',
    posts,
    now: NOW,
    windowSec: 300,
    pageSize: 100,
    matches: () => true,
    fetchedAt: FETCHED,
  });
  assert.equal(sample.rawCount, 100);
  assert.equal(sample.authors, 2);
  assert.equal(sample.capped, false);
  // min(100 posts, 2 authors * 3) = 6.
  assert.equal(sample.effectiveCount, 6);
});

test('retweets, promoted posts, outside-window posts and duplicates are dropped', () => {
  const sample = samplePosts({
    source: 'x',
    posts: [
      post({ id: 'keep', createdAt: '2026-12-06T02:24:00.000Z' }),
      post({ id: 'dup', createdAt: '2026-12-06T02:24:00.000Z' }),
      post({ id: 'dup', createdAt: '2026-12-06T02:24:00.000Z' }),
      post({ id: 'old', createdAt: '2026-12-06T02:19:00.000Z' }),
      post({ id: 'rt', isRetweet: true }),
      post({ id: 'ad', isPromoted: true }),
      post({ id: 'wrong', text: 'something else' }),
    ],
    now: NOW,
    windowSec: 300,
    pageSize: 20,
    matches: (entry) => entry.text.includes('Elon Musk'),
    fetchedAt: FETCHED,
  });
  assert.equal(sample.rawCount, 2);
  assert.equal(sample.effectiveCount, 2);
  assert.equal(sample.authors, 1);
});

test('an empty page is a valid zero sample, not a missing one', () => {
  const sample = samplePosts({
    source: 'bluesky',
    posts: [],
    now: NOW,
    windowSec: 300,
    pageSize: 100,
    matches: () => true,
    fetchedAt: FETCHED,
  });
  assert.equal(sample.rawCount, 0);
  assert.equal(sample.effectiveCount, 0);
  assert.equal(sample.authors, 0);
  assert.equal(sample.capped, false);
  assert.equal(sample.error, null);
});

function edit(user: string, timestamp: string): WikipediaEdit {
  return { user, timestamp };
}

test('wikipedia edits exclude bots and outside-window entries', () => {
  const sample = sampleEdits({
    edits: [
      edit('Alice', '2026-12-06T02:24:00.000Z'),
      edit('Alice', '2026-12-06T02:23:00.000Z'),
      edit('Bob', '2026-12-06T02:20:00.000Z'),
      edit('Carol', '2026-12-06T02:19:00.000Z'),
      edit('GreenC bot', '2026-12-06T02:24:00.000Z'),
    ],
    now: NOW,
    windowSec: 300,
    capped: false,
    fetchedAt: FETCHED,
  });
  assert.equal(sample.rawCount, 3);
  assert.equal(sample.authors, 2);
  assert.equal(sample.effectiveCount, 3);
  assert.equal(sample.capped, false);
  assert.equal(sample.ageSec, 30);
});
