import { englishInterfaceSource } from './helpers/localized-source.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORY_LEAD_MAX, RISING_FAST, TRENDING_SIZE, categoryParts, rowLines, trendFact, trendingApps } from '../src/lib/market/home-order';

// The Market home: Trending, then each category (its trending apps as big cards, the rest as icons), the apps built for
// YouEye and the bundles after the first categories.
const repoRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (p: string) => englishInterfaceSource(readFileSync(join(repoRoot, p), 'utf8'));

type App = { name: string; sourceId?: string; integration?: string; popularity?: { score?: number; trend?: number } };
const app = (name: string, popularity?: App['popularity'], integration = 'basic', sourceId = 'official'): App => ({ name, integration, popularity, sourceId });

test('Trending: the highest trend first, the score where there is no trend, native apps and unscored apps left out', () => {
  const apps = [
    app('Calm', { score: 0.9, trend: 0.2 }),
    app('Rising', { score: 0.4, trend: 0.95 }),
    app('Scored only', { score: 0.7 }),
    app('Native', { score: 0.99, trend: 0.99 }, 'native'),
    app('No numbers'),
  ];
  assert.deepEqual(trendingApps(apps).map((a) => a.name), ['Rising', 'Scored only', 'Calm']);
  // Ties by name.
  assert.deepEqual(trendingApps([app('b', { trend: 0.5 }), app('a', { trend: 0.5 })]).map((a) => a.name), ['a', 'b']);
});

test('Trending holds at most eight apps, and none for a market without popularity numbers', () => {
  const many = Array.from({ length: 20 }, (_, i) => app(`App ${String(i).padStart(2, '0')}`, { score: i / 20 }));
  const trending = trendingApps(many);
  assert.equal(TRENDING_SIZE, 8);
  assert.equal(trending.length, 8);
  assert.equal(trending[0].name, 'App 19');
  assert.deepEqual(trendingApps([app('Alpha'), app('Beta'), app('Cinema', undefined, 'native')]), []);
});

test('Trending: the official Market\'s apps before another market\'s, whose trend is on its own scale', () => {
  const apps = [app('Theirs', { trend: 0.99 }, 'basic', 'friends'), app('Ours', { trend: 0.4 })];
  assert.deepEqual(trendingApps(apps).map((a) => a.name), ['Ours', 'Theirs']);
});

test('a category leads with its trending apps as big cards, about a third of them, the rest as icons by score', () => {
  const many = Array.from({ length: 12 }, (_, i) => app(`App ${String(i).padStart(2, '0')}`, { score: i / 12, trend: (12 - i) / 12 }));
  const { lead, rest } = categoryParts(many);
  assert.equal(CATEGORY_LEAD_MAX, 3);
  // Highest trend first (App 00 rises fastest), at most three.
  assert.deepEqual(lead.map((a) => a.name), ['App 00', 'App 01', 'App 02']);
  // The rest by score, highest first; none twice.
  assert.equal(rest.length, 9);
  assert.equal(rest[0].name, 'App 11');
  assert.ok(rest.every((a) => !lead.includes(a)));
  // A third, rounded up: one card for up to three apps, two for four to six.
  assert.equal(categoryParts(many.slice(0, 1)).lead.length, 1);
  assert.equal(categoryParts(many.slice(0, 3)).lead.length, 1);
  assert.equal(categoryParts(many.slice(0, 5)).lead.length, 2);
  // Native apps and apps without numbers are never big cards; a market without numbers: icons only, by name.
  const plain = categoryParts([app('Zeta'), app('Cinema', { score: 0.9 }, 'native'), app('Alpha'), app('Beta')]);
  assert.deepEqual(plain.lead, []);
  assert.deepEqual(plain.rest.map((a) => a.name), ['Cinema', 'Alpha', 'Beta', 'Zeta']);
});

test('the Trending fact: stars, else downloads; "rising fast" only from real star growth', () => {
  assert.deepEqual(trendFact({ stars: 121_000, trend: 0.9, starsGained90d: 4000 }), { stars: 121_000, risingFast: true });
  // The trend is the score standing in (no 90-day growth yet): never "rising fast".
  assert.deepEqual(trendFact({ stars: 121_000, trend: 0.99, score: 0.99 }), { stars: 121_000, risingFast: false });
  assert.deepEqual(trendFact({ stars: 10, trend: RISING_FAST - 0.01, starsGained90d: 2 }), { stars: 10, risingFast: false });
  assert.deepEqual(trendFact({ pulls: 5_000_000, score: 0.4 }), { downloads: 5_000_000, monthly: false, risingFast: false });
  assert.deepEqual(trendFact({ pulls: 90_000, pullsSource: 'linuxserver' }), { downloads: 90_000, monthly: true, risingFast: false });
  assert.equal(trendFact({ score: 0.5 }), null);
  assert.equal(trendFact(undefined), null);
});

test('a row stacks one line for a few apps, two for a handful, three for many', () => {
  assert.deepEqual([1, 3, 4, 8, 9, 30].map(rowLines), [1, 1, 2, 2, 3, 3]);
});

test('the home: Trending first, two categories, then built for YouEye and bundles, then the other categories', () => {
  const page = read('src/app/market/page.tsx');
  const trending = page.indexOf('<ScrollRow id="trending"');
  const first = page.indexOf('{shelves.slice(0, BUILT_FOR_AFTER).map(categoryRow)}');
  const builtFor = page.indexOf('id="market-pick-built-for"');
  const bundles = page.indexOf('id="market-bundles"');
  const others = page.indexOf('{shelves.slice(BUILT_FOR_AFTER).map(categoryRow)}');
  assert.ok(trending > 0 && trending < first && first < builtFor && builtFor < bundles && bundles < others, 'order of the home');
  assert.match(page, /const BUILT_FOR_AFTER = 2;/);
  assert.match(page, /\{trending\.length > 0 && \(/);                    // hidden without numbers
  assert.match(page, /const trending = trendingApps\(unique\);/);
  assert.match(page, /\.sort\(byPopularity\) \}\)\)\s*\.filter\(\(shelf\) => shelf\.apps\.length > 0\)/); // empty categories hidden
  // A category: its trending apps as cards, the rest as icons, See all when it has more than a few.
  assert.match(page, /const \{ lead, rest \} = categoryParts\(shelf\.apps\);/);
  assert.match(page, /cards=\{lead\.length > 0 \? lead\.map\(trendCard\) : undefined\} lines=\{rowLines\(rest\.length\)\}/);
  assert.match(page, /onSeeAll=\{shelf\.apps\.length > 6 \? \(\) => seeAll\(shelf\.id\) : undefined\}/);
  assert.match(page, /const seeAll = \(id: string\) => \{ setCategory\(id\);/);
  // A search lists by name; a category's full grid in the Market's order.
  assert.match(page, /\.sort\(query \? \(a, b\) => a\.name\.localeCompare\(b\.name\) : byPopularity\)/);
});

test('rows: Get opens the install dialog, Open the installed app; every item is one link and its action', () => {
  const rows = read('src/components/market/market-rows.tsx');
  assert.match(rows, /`\$\{href\}\$\{href\.includes\('\?'\) \? '&' : '\?'\}install=1`/);
  assert.match(rows, /<a href=\{status\.url\} target="_blank" rel="noopener noreferrer" className="market-action"/);
  assert.match(rows, /if \(app\.installBlocked\) return null;/);
  // An app without screenshots shows its icon on its category's tile.
  assert.match(rows, /const noShot = <span className="market-card-noshot" style=\{\{ background: \(tile \|\| DEFAULT_TILE\)\.bg \}\}>/);
  // Keyboard: focus scrolls the row to the item; the buttons page through it.
  assert.match(rows, /closest\('\[data-market-item\]'\)/);
  assert.match(rows, /scrollIntoView\(\{ block: 'nearest', inline: 'nearest'/);
  // The cards' back and forward buttons show only when there is more that way.
  assert.match(rows, /\{!edges\.start && \(/);
  assert.match(rows, /\{!edges\.end && \(/);
  // In a section with icons too, the cards' list and buttons have their own names, apart from the icons'.
  assert.match(rows, /<CardStrip title=\{title\} headingId=\{headingId\} wide=\{wide\} own=\{Boolean\(children\)\}>/);
  assert.match(rows, /const next = market\(own \? 'scrollCardsNext' : 'scrollNext', \{ section: title \}\);/);
  assert.match(rows, /aria-labelledby=\{label \? undefined : headingId\} aria-label=\{label\}/);
  // The Trending fact in the app page's words, plural by the compact number.
  assert.match(rows, /market\('popularity\.stars', counted\(fact\.stars\)\)/);
  const css = readFileSync(join(repoRoot, 'src/app/settings-workspace.css'), 'utf8');
  assert.match(css, /\.market-item-link:focus-visible::after \{ outline: 2px solid var\(--ring\)/);
  assert.match(css, /\.market-action:focus-visible \{ outline: 2px solid var\(--ring\)/);
  const detail = read('src/app/market/[appId]/page.tsx');
  assert.match(detail, /if \(params\.get\('install'\) !== '1'\) return;/);
  assert.match(detail, /&& \(loadedStatus\?\.status \?\? 'not-installed'\) === 'not-installed'\) setShowInstallDialog\(true\);/);
});

test('the home\'s words are in every language the Control Panel ships', () => {
  const keys = ['trending', 'trendingHint', 'risingFast', 'get', 'getApp', 'openApp', 'seeAllCount', 'scrollPrevious', 'scrollNext',
    'cardsList', 'scrollCardsPrevious', 'scrollCardsNext'];
  for (const language of ['en', 'de', 'es', 'fr', 'ru']) {
    const messages = JSON.parse(readFileSync(join(repoRoot, 'messages', `${language}.json`), 'utf8'));
    for (const key of keys) assert.equal(typeof messages.marketStore[key], 'string', `${language}: marketStore.${key}`);
    // The old shelf's "See all" went with it.
    assert.equal(messages.marketStore.seeAll, undefined, `${language}: marketStore.seeAll`);
  }
});
