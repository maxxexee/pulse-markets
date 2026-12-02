import assert from 'node:assert/strict';
import { test } from 'node:test';
import { articleId, checkPulseCreation, parseArticleTitle } from '../src/pulse-creation.ts';

const basket = ['Jensen_Huang', 'Nvidia', 'OpenAI', 'Sam_Altman', 'Anthropic', 'Elon_Musk', 'Solana_(blockchain_platform)'];
const published = ['The_Sound_of_Music_(film)', 'Deshaun_Watson', 'Robert_Pattinson', 'Lizzy_Pattinson'];

/** Newest signed board, so a tradeable pulse has to settle after it. */
const base = { basket, published, latestBoardDay: '2026-12-01', taken: [] };

test('a URL, a label and an underscored title reduce to one article', () => {
  const expected = 'The_Sound_of_Music_(film)';
  assert.equal(parseArticleTitle('https://en.wikipedia.org/wiki/The_Sound_of_Music_(film)'), expected);
  assert.equal(parseArticleTitle('The Sound of Music (film)'), expected);
  assert.equal(parseArticleTitle('  The_Sound_of_Music_(film)  '), expected);
  assert.equal(parseArticleTitle('https://en.wikipedia.org/wiki/The%20Sound%20of%20Music%20(film)#Cast'), expected);
});

test('the article id is the title, so spellings collide instead of duplicating', () => {
  assert.equal(articleId('Deshaun Watson'), articleId('Deshaun_Watson'));
  assert.equal(articleId('https://en.wikipedia.org/wiki/Deshaun_Watson'), 'wiki:Deshaun_Watson');
});

test('only the first letter is case folded, so two casings are two pages', () => {
  assert.equal(parseArticleTitle('deshaun_watson'), 'Deshaun_watson');
  assert.notEqual(parseArticleTitle('deshaun_watson'), parseArticleTitle('Deshaun_Watson'));
});

test('input that cannot name a measured article is rejected', () => {
  assert.equal(parseArticleTitle(''), null);
  assert.equal(parseArticleTitle('   '), null);
  assert.equal(parseArticleTitle('Special:Search'), null);
  assert.equal(parseArticleTitle('https://en.wikipedia.org/wiki/'), null);
  assert.equal(parseArticleTitle('https://example.com/The_Sound_of_Music'), null);
});

test('a first pulse on a measured article passes', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'https://en.wikipedia.org/wiki/The_Sound_of_Music_(film)',
    epochDay: '2026-12-02',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result, {
    ok: true,
    article: 'The_Sound_of_Music_(film)',
    articleId: 'wiki:The_Sound_of_Music_(film)',
    storyKey: 'page:the sound of music',
  });
});

test('a pulse settling on the newest board day is already decided', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'The_Sound_of_Music_(film)',
    epochDay: '2026-12-01',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['day-closed'],
  );
  assert.match(result.rejections[0]?.message ?? '', /after 2026-12-01/);
});

test('an older settle day is refused for the same reason', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'The_Sound_of_Music_(film)',
    epochDay: '2026-11-20',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['day-closed'],
  );
});

test('the next open day is what a pulse should settle on', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'The_Sound_of_Music_(film)',
    epochDay: '2026-12-02',
  });
  assert.equal(result.ok, true);
});

test('an index constituent is not a pulse, it is already in the index', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'Sam Altman',
    epochDay: '2026-12-02',
    published: [...published, 'Sam_Altman'],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['basket-member'],
  );
});

test('an article no signed board has measured cannot settle', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'Some_Unmeasured_Person',
    epochDay: '2026-12-02',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['not-published'],
  );
});

test('a pulse already open on that day is refused under any spelling', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'Deshaun Watson',
    epochDay: '2026-12-02',
    taken: [{ topic: 'Deshaun_Watson', epochDay: '2026-12-02' }],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['duplicate-pulse'],
  );
});

test('the same article on a different day is a separate pulse', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'Deshaun_Watson',
    epochDay: '2026-12-03',
    taken: [{ topic: 'Deshaun_Watson', epochDay: '2026-12-02' }],
  });
  assert.equal(result.ok, true);
});

test('a second pulse on one story is refused even when the page differs', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'Lizzy_Pattinson',
    epochDay: '2026-12-02',
    taken: [{ article: 'Robert_Pattinson', topic: 'Robert Pattinson', epochDay: '2026-12-02' }],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['same-story'],
  );
  assert.match(result.rejections[0]?.message ?? '', /Robert Pattinson/);
});

test('a source that carries an article title is keyed on it, not the label', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'Deshaun Watson',
    epochDay: '2026-12-02',
    taken: [{ article: 'Deshaun_Watson', topic: 'Anything at all', epochDay: '2026-12-02' }],
  });
  assert.equal(result.ok, false);
});

test('a missing field is a rejection, not a crash', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'The_Sound_of_Music_(film)',
    epochDay: undefined as unknown as string,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['invalid-day'],
  );
});

test('an unknown board day cannot be judged, so it does not block', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'The_Sound_of_Music_(film)',
    epochDay: '2026-12-02',
    latestBoardDay: '',
  });
  assert.equal(result.ok, true);
});

test('every reason is reported at once', () => {
  const result = checkPulseCreation({
    ...base,
    article: 'Special:Search',
    epochDay: '2 December',
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.rejections.map((rejection) => rejection.kind),
    ['invalid-article', 'invalid-day'],
  );
});
