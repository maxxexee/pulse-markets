import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fetchTrendSeries,
  parseTrendSeries,
  TrendsError,
} from '../src/adapters/serp-trends.ts';
import { trendTilt, TrendsTape } from '../src/tape/trends.ts';

const START = Date.parse('2026-12-01T00:00:00Z');

/** A week of hourly points, with the last day scaled by `recentScale`. */
function points(recentScale = 1, hours = 168): readonly { at: string; value: number }[] {
  return Array.from({ length: hours }, (_, index) => ({
    at: new Date(START + index * 3_600_000).toISOString(),
    value: index >= hours - 24 ? 40 * recentScale : 40,
  }));
}

function body(values: readonly number[]): string {
  return JSON.stringify({
    interest_over_time: {
      timeline_data: values.map((value, index) => ({
        date: new Date(START + index * 3_600_000).toISOString(),
        timestamp: String(Math.floor((START + index * 3_600_000) / 1_000)),
        values: [{ query: 'nvidia', value: String(value), extracted_value: value }],
      })),
    },
  });
}

test('the timeline is read from the vendor response in time order', () => {
  const parsed = parseTrendSeries(body([10, 30, 20]));
  assert.equal(parsed.length, 3);
  assert.deepEqual(
    parsed.map((point) => point.value),
    [10, 30, 20],
  );
  assert.equal(parsed[0]?.at, new Date(START).toISOString());
});

test('a string timestamp is read and the partial bucket is dropped', () => {
  const raw = JSON.stringify({
    interest_over_time: {
      timeline_data: [
        { timestamp: '1796054400', values: [{ value: '62', extracted_value: 62 }] },
        { timestamp: 1796058000, values: [{ value: '81', extracted_value: 81 }] },
        {
          timestamp: '1796061600',
          partial_data: true,
          values: [{ value: '90', extracted_value: 90 }],
        },
      ],
    },
  });
  assert.deepEqual(
    parseTrendSeries(raw).map((point) => point.value),
    [62, 81],
  );
});

test('a vendor error object is a refusal, not an empty series', () => {
  assert.throws(() => parseTrendSeries('{"error":"Invalid API key"}'), TrendsError);
  assert.throws(() => parseTrendSeries('not json'), /not JSON/);
  assert.throws(() => parseTrendSeries('{"interest_over_time":{}}'), /no timeline/);
});

test('a missing key is refused before any request is made', async () => {
  let called = 0;
  const fetchImpl = (async (): Promise<Response> => {
    called += 1;
    return new Response(body([1]), { status: 200 });
  }) as unknown as typeof fetch;
  await assert.rejects(
    fetchTrendSeries({ term: 'Nvidia', apiKey: '', fetchImpl }),
    /SERPAPI_KEY/,
  );
  assert.equal(called, 0);
});

test('the request never puts the key in an error message', async () => {
  const fetchImpl = (async (): Promise<Response> => {
    return new Response('nope', { status: 401 });
  }) as unknown as typeof fetch;
  await assert.rejects(
    fetchTrendSeries({ term: 'Nvidia', apiKey: 'secret-key', fetchImpl }),
    (error: Error) => {
      assert.doesNotMatch(error.message, /secret-key/);
      return /HTTP 401/.test(error.message);
    },
  );
});

test('a week at a flat level produces no tilt', () => {
  const verdict = trendTilt(points());
  assert.equal(verdict.status, 'ok');
  assert.equal(verdict.ratio, 1);
  assert.equal(verdict.tilt, 0);
});

test('the last day is compared with the rest of the week', () => {
  const up = trendTilt(points(2));
  assert.equal(up.ratio, 2);
  assert.equal(up.tilt, 0.88);
  const down = trendTilt(points(0));
  assert.equal(down.ratio, 0);
  assert.ok((down.tilt ?? 0) < -0.99);
});

test('a short series and a quiet term stay silent', () => {
  assert.equal(trendTilt(points(1, 20)).status, 'warming');
  const quiet = points().map((point) => ({ ...point, value: 0 }));
  assert.equal(trendTilt(quiet).status, 'thin');
  assert.equal(trendTilt(quiet).tilt, null);
});

test('one paid search covers a day, and a failure keeps the last reading', async () => {
  let calls = 0;
  let fail = false;
  const fetchImpl = (async (): Promise<Response> => {
    calls += 1;
    if (fail) return new Response('nope', { status: 500 });
    return new Response(body(points(2).map((point) => point.value)), { status: 200 });
  }) as unknown as typeof fetch;

  const tape = await TrendsTape.open({ path: '/nonexistent/trends.jsonl', apiKey: 'key', fetchImpl });
  const first = await tape.read('nvidia', 'Nvidia', new Date('2026-12-08T00:00:00Z'));
  assert.equal(first.status, 'ok');
  assert.equal(calls, 1);

  const sameDay = await tape.read('nvidia', 'Nvidia', new Date('2026-12-08T06:00:00Z'));
  assert.equal(sameDay.tilt, first.tilt);
  assert.equal(calls, 1);

  fail = true;
  const nextDay = await tape.read('nvidia', 'Nvidia', new Date('2026-12-09T01:00:00Z'));
  assert.equal(calls, 2);
  assert.equal(nextDay.status, 'stale');
  assert.match(nextDay.error ?? '', /HTTP 500/);
  assert.equal(nextDay.tilt, first.tilt);

  // Inside the retry window the tape does not spend another search.
  await tape.read('nvidia', 'Nvidia', new Date('2026-12-09T01:10:00Z'));
  assert.equal(calls, 2);
});

test('without a key the source reports itself off rather than failing', async () => {
  const tape = await TrendsTape.open({ path: '/nonexistent/trends.jsonl', apiKey: '' });
  const reading = await tape.read('nvidia', 'Nvidia', new Date('2026-12-08T00:00:00Z'));
  assert.equal(reading.status, 'disabled');
  assert.equal(reading.tilt, null);
});
