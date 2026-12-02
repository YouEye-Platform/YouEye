// Popularity of a market's apps (src/lib/market/popularity.ts): the generator's score and trend from popularity.json,
// the index field every box reads, and the order and facts line the Market shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MarketIndexEntrySchema, readMarketIndex } from '../src/lib/market/market-format';
import { computePopularity, readPopularityFile, type PopularityFile } from '../src/lib/market/popularity';
import { readFileSync } from 'node:fs';
import { createTranslator } from 'next-intl';

import { byPopularity, popularityFacts, popularityLine, popularityOf, pluralNumber } from '../src/lib/market/popularity-view';

const FETCHED = '2026-12-01T16:14:31Z';
const daysBefore = (days: number) => new Date(Date.parse(FETCHED) - days * 86_400_000).toISOString().slice(0, 10);
const near = (actual: number | undefined, expected: number, what: string) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= 0.0006, `${what}: ${actual}, expected about ${expected}`);

function file(apps: Record<string, Partial<PopularityFile['apps'][string]>>): PopularityFile {
  return { fetched: FETCHED, apps: Object.fromEntries(Object.entries(apps).map(([id, record]) => [id, {
    repo: null, stars: null, stars_90d_ago: null, pulls: null, pulls_source: null, last_release: null, archived: false, ...record,
  }])) };
}

const SAMPLE = file({
  // Every number, in the middle of each.
  all: { repo: 'https://github.com/example/all', stars: 1000, stars_90d_ago: 900, pulls: 1_000_000, pulls_source: 'dockerhub', last_release: daysBefore(10) },
  // Only stars (no history yet, no image count).
  stars: { repo: 'https://codeberg.org/example/stars', stars: 10 },
  // Only pulls (a repository the collector could not read).
  pulls: { pulls: 500_000_000, pulls_source: 'dockerhub' },
  // No number at all: facts only, no score.
  none: { repo: 'https://example.org/none', last_release: daysBefore(3) },
  // The most stars and the most growth, but archived.
  archived: { repo: 'https://gitlab.com/example/archived', stars: 5000, stars_90d_ago: 4000, archived: true },
  // Monthly pulls are ranked only among monthly pulls.
  monthly: { pulls: 100, pulls_source: 'linuxserver', last_release: daysBefore(400) },
  // Not in the market: ignored, and it ranks nothing.
  gone: { stars: 1_000_000, stars_90d_ago: 0, pulls: 1, pulls_source: 'dockerhub' },
});
const IDS = ['all', 'stars', 'pulls', 'none', 'archived', 'monthly'];

test('score: ranks among the apps that have each number, weighted, pulled to the middle by what is missing', () => {
  const result = computePopularity(SAMPLE, IDS);
  assert.deepEqual([...result.keys()], ['all', 'archived', 'monthly', 'none', 'pulls', 'stars'], 'every listed app, sorted; never "gone"');

  // stars: stars 10 → 1/6, all 1000 → 1/2, archived 5000 → 5/6. growth: all 100 → 1/4, archived 1000 → 3/4.
  // dockerhub pulls: all 1M → 1/4, pulls 500M → 3/4 ("gone"'s pulls are not ranked). linuxserver: monthly alone → 1/2.
  const all = result.get('all')!;
  near(all.score, 0.5 * 0.5 + 0.35 * 0.25 + 0.15 * 0.25, 'all.score');
  near(all.trend, 0.25, 'all.trend: the rank of its star growth');
  assert.deepEqual({ ...all, score: undefined, trend: undefined }, {
    score: undefined, trend: undefined, stars: 1000, forge: 'github', stars_90d: 100, pulls: 1_000_000, pulls_source: 'dockerhub',
    last_release: daysBefore(10),
  });

  // Only stars: confidence 0.5.
  const stars = result.get('stars')!;
  near(stars.score, 0.5 * (1 / 6) + 0.5 * 0.5, 'stars.score');
  assert.equal(stars.trend, undefined, 'other apps have star growth: without its own it has no trend (a score is no growth)');
  assert.equal(stars.forge, 'codeberg');
  assert.equal(stars.stars_90d, undefined);

  // Only pulls: confidence 0.15, so a huge pull count moves the score only a little above the middle.
  const pulls = result.get('pulls')!;
  near(pulls.score, 0.15 * 0.75 + 0.85 * 0.5, 'pulls.score');
  assert.equal(pulls.stars, undefined);
  assert.equal(pulls.forge, undefined);

  // No number: facts only.
  assert.deepEqual(result.get('none'), { last_release: daysBefore(3) });

  // Archived: × 0.6.
  const archived = result.get('archived')!;
  near(archived.score, (0.5 * (5 / 6) + 0.35 * 0.75 + 0.15 * 0.5) * 0.6, 'archived.score');
  near(archived.trend, 0.75, 'archived.trend');
  assert.equal(archived.archived, true);
  assert.equal(archived.forge, 'gitlab');

  // No release for more than a year before `fetched`: × 0.6 too.
  near(result.get('monthly')!.score, (0.15 * 0.5 + 0.85 * 0.5) * 0.6, 'monthly.score');
  assert.equal(result.get('monthly')!.pulls_source, 'linuxserver');

  for (const value of result.values()) {
    for (const share of [value.score, value.trend]) if (share !== undefined) assert.equal(share, Math.round(share * 1000) / 1000, 'three decimals');
    assert.ok(MarketIndexEntrySchema.parse({ id: 'x', kind: 'container', name: 'X', popularity: value }).popularity, 'the reader takes it');
  }
});

test('score: equal numbers share a rank, a lone number is the middle, a lost star counts as growth below zero', () => {
  const result = computePopularity(file({
    a: { stars: 50, stars_90d_ago: 60 }, b: { stars: 50, stars_90d_ago: 40 }, c: { stars: 70 },
  }), ['a', 'b', 'c']);
  // stars: a and b share ranks 0 and 1 → (0 + 2/2)/3 = 1/3; c → (2 + 1/2)/3 = 5/6. growth: a −10 → 1/4, b +10 → 3/4.
  near(result.get('a')!.score, 0.5 * (1 / 3) + 0.35 * 0.25 + 0.15 * 0.5, 'a.score');
  assert.equal(result.get('a')!.stars_90d, -10);
  near(result.get('b')!.trend, 0.75, 'b.trend');
  near(result.get('c')!.score, 0.5 * (5 / 6) + 0.5 * 0.5, 'c.score');
  near(computePopularity(file({ solo: { stars: 3, stars_90d_ago: 3 } }), ['solo']).get('solo')!.score, 0.5, 'a lone app is the middle');
});

test('trend: the score stands in for every app while no app has the stars of 90 days ago', () => {
  const result = computePopularity(file({
    a: { stars: 10 }, b: { stars: 300, archived: true }, c: { pulls: 9, pulls_source: 'dockerhub' }, d: { last_release: daysBefore(1) },
  }), ['a', 'b', 'c', 'd']);
  for (const id of ['a', 'b', 'c']) assert.equal(result.get(id)!.trend, result.get(id)!.score, `${id}: trend = score`);
  assert.equal(result.get('d')!.trend, undefined, 'no number, no score, no trend');
});

test('popularity.json: a malformed file is refused with its reasons; unknown fields are ignored', () => {
  assert.throws(() => readPopularityFile('{'), /popularity\.json: not JSON/);
  assert.throws(() => readPopularityFile(JSON.stringify({ apps: {} })), /fetched/);
  assert.throws(() => readPopularityFile(JSON.stringify({ fetched: 'last week', apps: {} })), /fetched: must be an ISO time/);
  assert.throws(() => readPopularityFile(JSON.stringify({ fetched: '2026-02-29T10:00:00Z', apps: {} })), /fetched: must be an ISO time/, 'no 29 February in 2026');
  assert.equal(readPopularityFile(JSON.stringify({ fetched: '2028-02-29', apps: {} })).fetched, '2028-02-29', 'a date alone, on a leap day');
  for (const [record, pattern] of [
    [{ stars: -1 }, /apps\.a\.stars/],
    [{ stars: 1.5 }, /apps\.a\.stars/],
    [{ stars: '12' }, /apps\.a\.stars/],
    [{ pulls: 5 }, /apps\.a\.pulls_source: pulls need pulls_source/],
    [{ pulls: 5, pulls_source: 'quay' }, /apps\.a\.pulls_source/],
    [{ repo: 'http://example.org/a' }, /apps\.a\.repo: must be an https URL/],
    [{ last_release: '01/02/2026' }, /apps\.a\.last_release/],
    [{ last_release: '2026-02-30' }, /apps\.a\.last_release/],
    [{ last_release: '2026-13-01T00:00:00Z' }, /apps\.a\.last_release/],
    [{ archived: 'yes' }, /apps\.a\.archived/],
  ] as const) {
    assert.throws(() => readPopularityFile(JSON.stringify({ fetched: FETCHED, apps: { a: record } })), pattern, JSON.stringify(record));
  }
  const read = readPopularityFile(JSON.stringify({ fetched: FETCHED, future: 1, apps: {
    a: { stars: 1, future: true }, b: {}, c: { last_release: '2026-11-30T08:00:00Z', stars: null, repo: null },
  } }));
  assert.deepEqual(computePopularity(read, ['a', 'b', 'c']), new Map([
    ['a', { score: 0.5, trend: 0.5, stars: 1 }],
    ['c', { last_release: '2026-11-30' }],
  ]), 'an app with no field at all gets no popularity; an ISO time becomes its date');
});

test('the box: a popularity it cannot use is dropped, never the entry; old fields stay as they are', () => {
  const entry = (popularity: unknown) => ({ id: 'a', kind: 'container', name: 'A', version: '1', popularity });
  const index = readMarketIndex(JSON.stringify({ schema: 'youeye.market-index.v1', apps: [
    entry({ score: 0.7, trend: 0.2, stars: 12, forge: 'github', future: 'ignored' }),
    { ...entry({ score: 7 }), id: 'b' },
    { ...entry('high'), id: 'c' },
    { ...entry({ archived: false }), id: 'd' },
  ] }));
  assert.deepEqual(index.warnings, []);
  assert.deepEqual(index.apps.map((app) => [app.id, app.popularity]), [
    ['a', { score: 0.7, trend: 0.2, stars: 12, forge: 'github' }], ['b', undefined], ['c', undefined], ['d', undefined],
  ]);
  assert.deepEqual(popularityOf(index.apps[0]), { score: 0.7, trend: 0.2, stars: 12, forge: 'github' });
  assert.equal(popularityOf(index.apps[1]), undefined);
});

test('the Market order: by score, highest first; ties and apps without a score by name, after the scored ones', () => {
  const app = (name: string, score?: number, sourceId = 'official') => ({ name, sourceId, popularity: score === undefined ? undefined : { score } });
  const apps = [app('Notes'), app('Bazarr', 0.4), app('Alpha', 0.4), app('Zulu', 0.9), app('Cinema'), app('Mid', 0.5)];
  assert.deepEqual([...apps].sort(byPopularity).map((a) => a.name), ['Zulu', 'Mid', 'Alpha', 'Bazarr', 'Cinema', 'Notes']);
  assert.deepEqual([app('b'), app('a')].sort(byPopularity).map((a) => a.name), ['a', 'b'], 'without any score: by name, as before');
  // Another market's scores rank its apps among its own only: after the official Market's scored apps, before the
  // apps without a score.
  const mixed = [app('Theirs top', 0.99, 'other'), app('Ours low', 0.1), app('Plain'), app('Theirs low', 0.2, 'other'), app('Ours top', 0.8)];
  assert.deepEqual(mixed.sort(byPopularity).map((a) => a.name), ['Ours top', 'Ours low', 'Theirs top', 'Theirs low', 'Plain']);
});

test('the facts line: what the numbers are, in words, never a rating', () => {
  const now = Date.parse('2026-12-04T10:00:00Z');
  assert.deepEqual(popularityFacts({ score: 0.8, stars: 93_000, forge: 'github', pulls: 810_000_000, pullsSource: 'dockerhub', lastRelease: '2026-12-01' }, now), [
    { kind: 'stars', count: 93_000, forge: 'GitHub' },
    { kind: 'downloads', count: 810_000_000, monthly: false },
    { kind: 'lastRelease', value: -3, unit: 'day' },
  ]);
  assert.deepEqual(popularityFacts({ stars: 5, pulls: 100, pullsSource: 'linuxserver', lastRelease: '2025-09-01', archived: true }, now), [
    { kind: 'stars', count: 5, forge: undefined },
    { kind: 'downloads', count: 100, monthly: true },
    { kind: 'lastRelease', value: -1, unit: 'year' },
    { kind: 'archived' },
  ]);
  assert.deepEqual(popularityFacts({ lastRelease: '2026-10-01' }, now), [{ kind: 'lastRelease', value: -2, unit: 'month' }]);
  assert.deepEqual(popularityFacts({ lastRelease: '2026-12-04' }, now), [{ kind: 'lastRelease', value: 0, unit: 'day' }]);
  assert.deepEqual(popularityFacts({ lastRelease: '2026-12-09' }, now), [{ kind: 'lastRelease', value: 0, unit: 'day' }], 'a date ahead of the clock is today');
  assert.deepEqual(popularityFacts({ score: 0.5 }, now), []);
  assert.deepEqual(popularityFacts(undefined, now), []);
});

test('the facts line in every language: compacted counts take the plural a unit word needs, years and months with a number', () => {
  const now = Date.parse('2026-12-04T10:00:00Z');
  const line = (locale: string, popularity: Parameters<typeof popularityLine>[0]) => {
    const messages = JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), 'utf8'));
    const errors: unknown[] = [];
    const t = createTranslator({ locale, messages, namespace: 'marketStore', onError: (error) => errors.push(error) });
    const text = popularityLine(popularity, now, locale, (key, values) => (t as (k: string, v: Record<string, string | number>) => string)(key, values));
    assert.deepEqual(errors, [], `${locale}: no missing or broken message`);
    assert.doesNotMatch(text, /\{|popularity\./, `${locale}: ${text}`);
    return text;
  };
  const big = { stars: 93_412, forge: 'github', pulls: 810_000_000, pullsSource: 'dockerhub', lastRelease: '2026-12-01' };
  assert.equal(line('en', big), '93.4K stars on GitHub · 810M downloads · last release 3 days ago');
  assert.equal(line('en', { stars: 1, lastRelease: '2025-09-01', archived: true }), '1 star · last release 1 year ago · repository archived');
  assert.equal(line('en', { pulls: 100, pullsSource: 'linuxserver', lastRelease: '2026-12-03' }), '100 downloads a month · last release yesterday');
  assert.equal(line('en', { lastRelease: '2026-11-01' }), 'last release 1 month ago');
  // Russian: after "тыс." and "млн" the noun is always genitive plural; counts shown in full decline as usual.
  assert.match(line('ru', { stars: 1001, forge: 'github' }), /^1\sтыс\. звёзд на GitHub$/);
  assert.match(line('ru', { stars: 2003 }), /^2\sтыс\. звёзд$/);
  assert.match(line('ru', { pulls: 1_000_001, pullsSource: 'dockerhub' }), /^1\sмлн загрузок$/);
  assert.equal(line('ru', { stars: 21 }), '21 звезда');
  assert.equal(line('ru', { stars: 3 }), '3 звезды');
  assert.equal(line('ru', { stars: 11 }), '11 звёзд');
  for (const locale of ['de', 'es', 'fr']) {
    assert.ok(line(locale, big).includes('GitHub'), locale);
    assert.ok(line(locale, { stars: 1 }).length > 0, locale);
  }
  assert.equal(line('de', { stars: 1 }), '1 Stern');
  assert.equal(line('de', { stars: 1001 }), '1001 Sterne');
  assert.equal(line('en', undefined), '');
  assert.equal(pluralNumber(21, '21'), 21);
  assert.equal(pluralNumber(1001, '1 тыс.'), 5);
});
