/**
 * An app's page in the Market shows what it works with and the bundles that add to it: worked out on the box from the
 * `connects:` and `provides:` of its markets' apps and from their bundles (lib/market/app-peers.ts), served by
 * `GET /api/market/app/<id>` with each peer's state, and connected with the same approval as Settings
 * (`POST /api/suggestions`, the pair named by its two apps).
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { appPacks, appPeers, withPeerState } from '../src/lib/market/app-peers';
import * as peersModule from '../src/lib/market/app-peers';
import { OFFICIAL_MARKET_ADDRESSES } from '../src/lib/market/source';
import type { MarketApp, MarketBundle } from '../src/lib/market/types';
import { buildFixtureMarket } from './fixtures/market';
import { load, loadSuggestionsRoute, marketWorld, root, withMarketState } from './fixtures/market-world';

const OFFICIAL = OFFICIAL_MARKET_ADDRESSES.main;
type Listed = Parameters<typeof appPeers>[0];
const app = (id: string, more: Partial<MarketApp> = {}): Listed => ({ id, sourceId: 'official', ...more });
const bundle = (id: string, members: string[]): MarketBundle => ({
  id, name: id, description: '', members, connections: [], storageGroups: [], sourceId: 'official',
});
const ids = (peers: Array<{ appId: string }>) => peers.map((peer) => peer.appId);

test('an app works with the apps it connects to, by id or by a type they provide, and those that connect to it', () => {
  const listing = [
    app('search', { connects: [{ type: 'search-engine', description: 'Any search engine' }, { app: 'searxng', description: 'Private meta-search engine' }, { app: 'whoogle' }] }),
    app('searxng', { provides: ['search-engine'] }),
    app('engine-two', { provides: ['search-engine'] }),
    app('portal', { connects: [{ app: 'search', description: 'Shows your searches' }] }),
    app('unrelated'),
  ];
  const peers = appPeers(listing[0], listing);
  // Whoogle is in no market here: left out. SearXNG once, with the words of the entry that names it.
  assert.deepEqual(peers, [
    { appId: 'searxng', sourceId: 'official', connections: [{ from: 'search', to: 'searxng', description: 'Private meta-search engine' }] },
    { appId: 'engine-two', sourceId: 'official', connections: [{ from: 'search', to: 'engine-two', description: 'Any search engine' }] },
    { appId: 'portal', sourceId: 'official', connections: [{ from: 'portal', to: 'search', description: 'Shows your searches' }] },
  ]);
  // The other way round: SearXNG lists Search, which wants it by id and by the type it provides.
  assert.deepEqual(appPeers(listing[1], listing), [
    { appId: 'search', sourceId: 'official', connections: [{ from: 'search', to: 'searxng', description: 'Private meta-search engine' }] },
  ]);
  assert.deepEqual(appPeers(listing[4], listing), [], 'an app with no connections has none');
});

test('each app is taken once, from the official Market first; apps added by address are not peers; both ways is one peer', () => {
  const listing = [
    app('a', { connects: [{ app: 'b' }] }),
    app('b', { sourceId: 'friend', connects: [{ app: 'a', description: 'from the friend' }] }),
    app('b', { connects: [{ app: 'a', description: 'official words' }] }),
    app('c', { sourceId: 'direct:x', connects: [{ app: 'a' }] }),
  ];
  assert.deepEqual(appPeers(listing[0], listing), [
    { appId: 'b', sourceId: 'official', connections: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a', description: 'official words' }] },
  ]);
});

test('a peer is Get until installed, Installed while there is nothing to connect, Connect while one can be made', () => {
  const peers = [
    { appId: 'prowlarr', connections: [{ from: 'sonarr', to: 'prowlarr' }] },
    { appId: 'bazarr', connections: [{ from: 'bazarr', to: 'sonarr' }] },
    { appId: 'both', connections: [{ from: 'sonarr', to: 'both' }, { from: 'both', to: 'sonarr' }] },
  ];
  const state = (installed: string[], connected: string[], notDeclared: string[] = []) => withPeerState('sonarr', peers, new Set(installed),
    (from, to) => connected.includes(`${from}>${to}`) ? { bridgeId: `bridge-${from}-${to}` } : undefined, (from, to) => !notDeclared.includes(`${from}>${to}`))
    .map((peer) => `${peer.appId}:${peer.state}`);
  assert.deepEqual(state([], []), ['prowlarr:get', 'bazarr:get', 'both:get']);
  assert.deepEqual(state(['prowlarr', 'bazarr', 'both'], []), ['prowlarr:installed', 'bazarr:installed', 'both:installed']);
  assert.deepEqual(state(['sonarr', 'prowlarr', 'bazarr', 'both'], ['bazarr>sonarr', 'sonarr>both']),
    ['prowlarr:connect', 'bazarr:connected', 'both:connect']);
  assert.deepEqual(state(['sonarr', 'prowlarr', 'both'], ['sonarr>prowlarr', 'sonarr>both', 'both>sonarr']),
    ['prowlarr:connected', 'bazarr:get', 'both:connected']);
  // What the installed releases do not declare (or a second provider) is not offered: nothing to do here.
  assert.deepEqual(state(['sonarr', 'prowlarr', 'both'], ['sonarr>both'], ['sonarr>prowlarr', 'both>sonarr']),
    ['prowlarr:installed', 'bazarr:get', 'both:connected']);
  const both = withPeerState('sonarr', peers, new Set(['sonarr', 'both']),
    (from, to) => from === 'sonarr' ? { bridgeId: `bridge-${from}-${to}` } : undefined, () => true)[2];
  assert.deepEqual(both.connections, [
    { from: 'sonarr', to: 'both', connected: true, bridgeId: 'bridge-sonarr-both' }, { from: 'both', to: 'sonarr', connectable: true },
  ]);
  // A made connection whose connect file failed says so, with the reason; one left to make still comes first.
  const failed = (connectable: boolean) => withPeerState('sonarr', peers, new Set(['sonarr', 'both']),
    (from, to) => from === 'sonarr' ? { bridgeId: `bridge-${from}-${to}`, setupFailed: { reason: 'HTTP 401' } } : undefined,
    () => connectable)[2];
  assert.equal(failed(true).state, 'connect');
  assert.equal(failed(false).state, 'setup-failed');
  assert.deepEqual(failed(false).connections[0].setupFailed, { reason: 'HTTP 401' });
});

test('the packs for an app are the bundles it is in, with what is missing, and none once every member is there', () => {
  const bundles = [bundle('smart-home', ['mosquitto', 'zigbee2mqtt', 'home-assistant']), bundle('other', ['x', 'y'])];
  assert.deepEqual(appPacks('home-assistant', bundles, new Set(['home-assistant'])).map((pack) => [pack.bundle.id, pack.missing]),
    [['smart-home', ['mosquitto', 'zigbee2mqtt']]]);
  assert.deepEqual(appPacks('home-assistant', bundles, new Set(['home-assistant', 'mosquitto', 'zigbee2mqtt'])), []);
  assert.deepEqual(appPacks('x', bundles, new Set()).map((pack) => pack.missing), [['x', 'y']]);
  assert.deepEqual(appPacks('nothing', bundles, new Set()), []);
});

// ─── the official catalog ───

/** The official catalog built as the Market publishes it, from YE-AppMarket beside YouEye (or MARKET_ROOT). */
async function officialCatalog(t: test.TestContext) {
  const repoRoot = path.join(root, '..', '..');
  const marketRoot = [process.env.MARKET_ROOT && path.resolve(root, process.env.MARKET_ROOT), path.join(repoRoot, 'YE-AppMarket')]
    .find((candidate): candidate is string => !!candidate && existsSync(path.join(candidate, 'catalog.yaml')));
  if (!marketRoot) { t.skip('YE-AppMarket is not checked out beside YouEye (set MARKET_ROOT)'); return null; }
  const generator = await import('../scripts/market-build').catch(() => null) as typeof import('../scripts/market-build') | null;
  if (!generator?.buildMarket) { t.skip('the market generator is not available'); return null; }
  return generator.buildMarket(marketRoot, { commit: 'fixture', sequence: 1795000000 });
}

test('the official catalog: what Sonarr, Mosquitto and Search work with, and Smart home for Home Assistant', async (t) => {
  const market = await officialCatalog(t);
  if (!market) return;
  await withMarketState(async () => {
    const world = marketWorld({ [OFFICIAL]: market.files }, { boxVersion: '99.0.0' });
    const listing: MarketApp[] = await world.catalog.fetchAvailableApps();
    const bundles: MarketBundle[] = await world.catalog.fetchBundles();
    const peersOf = (id: string) => ids(appPeers(listing.find((entry) => entry.id === id)!, listing)).sort();
    // The peers each of these must have; the catalog grows (Sonarr works with Cleanuparr and Jellyfin too since), so
    // an app added to the catalog never breaks this, only one of these leaving it.
    const includes = (id: string, expected: string[]) => {
      const peers = peersOf(id);
      assert.deepEqual(expected.filter((peer) => !peers.includes(peer)), [], `${id} works with ${peers.join(', ')}`);
    };
    includes('sonarr', ['bazarr', 'jellyseerr', 'prowlarr', 'qbittorrent', 'sabnzbd']);
    includes('mosquitto', ['home-assistant', 'zigbee2mqtt']);
    includes('search', ['searxng']);
    // What Sonarr's page says of Prowlarr is Sonarr's own entry for it.
    const sonarr = appPeers(listing.find((entry) => entry.id === 'sonarr')!, listing);
    assert.deepEqual(sonarr.find((peer) => peer.appId === 'prowlarr')!.connections,
      [{ from: 'sonarr', to: 'prowlarr', description: 'Manage indexers for Sonarr in Prowlarr' }]);
    assert.ok(appPacks('home-assistant', bundles, new Set()).some((pack) => pack.bundle.id === 'smart-home'), 'Home Assistant is in Smart home');
    assert.deepEqual(appPacks('home-assistant', bundles, new Set(['home-assistant'])).find((pack) => pack.bundle.id === 'smart-home')!.missing.sort(),
      ['mosquitto', 'zigbee2mqtt']);
  })();
});

// ─── the detail API ───

function detailRoute(world: ReturnType<typeof marketWorld>, installed: string[], bridges: Array<{ from: string; to: string }>,
  { admin = true, declared = (from: string, to: string) => from === 'sonarr' && to === 'prowlarr', links = [] as Array<{ from: string; to: string; gone?: true }> } = {}) {
  const json = (body: unknown, init?: ResponseInit) => Response.json(body, init);
  return load('src/app/api/market/app/[appId]/route.ts', {
    'next/server': { NextResponse: { json } },
    // A standard user reads the entry too (no admin check refuses them); only the connection states need an admin.
    '@/lib/auth/session': { getSession: async () => ({ userId: admin ? 'admin' : 'someone', isAdmin: admin }) },
    '@/lib/bridges/suggestions': { suggestionForPair: async (from: string, to: string) => (declared(from, to) ? { id: `bridge-${from}-${to}` } : null) },
    '@/lib/market/catalog': world.catalog,
    '@/lib/market/app-peers': peersModule,
    '@/lib/bridges/store': { loadBridges: async () => bridges },
    '@/lib/bridges/links': { loadLinks: async () => links.map((link) => ({ id: `link-${link.from}-to-${link.to}`, ...link })) },
    '@/lib/market/direct-apps': {
      directMarketAppToMarketApp: () => { throw new Error('no Added apps here'); },
      getDirectMarketApp: async () => null,
      listDirectMarketAppViews: async () => [],
    },
    '@/lib/market/installed-apps': { getInstalledApp: async () => null },
    '@/lib/market/market-store': world.store,
    '@/lib/market/metadata': {
      readInstallMetadata: async () => null,
      listReadableInstalledApps: async () => installed.map((appId) => ({ appId })),
    },
    '@/lib/market/source': world.sources,
    '@/lib/market/update-routing': { recordedCatalogSourceIds: () => [] },
  });
}

const connectsTo = (target: string, description: string) => ({ connects: [{ app: target, name: target, description, scope: 'service' }] });

test('the detail API serves each peer with its state on this box, and the packs still missing a member', withMarketState(async () => {
  const site = buildFixtureMarket({ sequence: 1795000000, commit: 'c1', apps: [
    { id: 'sonarr', changes: connectsTo('prowlarr', 'Manage indexers for Sonarr in Prowlarr') },
    { id: 'prowlarr', changes: { provides: [{ type: 'indexer', scope: 'service' }] } },
    { id: 'bazarr', changes: connectsTo('sonarr', 'Fetch subtitles for your TV series') },
  ], bundles: [{ id: 'media', members: ['prowlarr', 'sonarr'] }] }).files;
  const world = marketWorld({ [OFFICIAL]: site }, { boxVersion: '99.0.0' });
  const get = async (route: ReturnType<typeof detailRoute>, appId: string) => {
    const url = new URL(`https://control.example.test/api/market/app/${appId}`);
    const answer = await route.GET(Object.assign(new Request(url), { nextUrl: url }), { params: Promise.resolve({ appId }) });
    assert.equal(answer.status, 200);
    return answer.json();
  };
  const states = (body: { worksWith: Array<{ appId: string; state: string }> }) => body.worksWith.map((peer) => `${peer.appId}:${peer.state}`);

  const nothing = await get(detailRoute(world, [], []), 'sonarr');
  assert.deepEqual(states(nothing), ['prowlarr:get', 'bazarr:get']);
  assert.equal(nothing.worksWith[0].connections[0].description, 'Manage indexers for Sonarr in Prowlarr');
  assert.deepEqual(nothing.packs.map((pack: { bundle: { id: string }; missing: string[] }) => [pack.bundle.id, pack.missing]), [['media', ['prowlarr', 'sonarr']]]);

  // Sonarr and Prowlarr installed, not connected: Connect; Sonarr's pack is complete, so it is not offered.
  const both = await get(detailRoute(world, ['sonarr', 'prowlarr'], []), 'sonarr');
  assert.deepEqual(states(both), ['prowlarr:connect', 'bazarr:get']);
  assert.deepEqual(both.packs, []);
  assert.deepEqual(states(await get(detailRoute(world, ['sonarr', 'prowlarr'], [{ from: 'sonarr', to: 'prowlarr' }]), 'sonarr')),
    ['prowlarr:connected', 'bazarr:get']);
  // The installed Sonarr does not declare it (an older release): nothing to connect.
  assert.deepEqual(states(await get(detailRoute(world, ['sonarr', 'prowlarr'], [], { declared: () => false }), 'sonarr')),
    ['prowlarr:installed', 'bazarr:get']);
  // Someone who is not an admin is not told which apps are connected.
  const household = await get(detailRoute(world, ['sonarr', 'prowlarr'], [{ from: 'sonarr', to: 'prowlarr' }], { admin: false }), 'sonarr');
  assert.deepEqual(states(household), ['prowlarr:installed', 'bazarr:get']);
  assert.deepEqual(household.worksWith[0].connections, [{ from: 'sonarr', to: 'prowlarr', description: 'Manage indexers for Sonarr in Prowlarr' }]);
  // A link (made on its own, no approval) is connected, never Connect; one whose provider is gone is not.
  assert.deepEqual(states(await get(detailRoute(world, ['sonarr', 'prowlarr'], [], { declared: () => false, links: [{ from: 'sonarr', to: 'prowlarr' }] }), 'sonarr')),
    ['prowlarr:connected', 'bazarr:get']);
  assert.deepEqual(states(await get(detailRoute(world, ['sonarr', 'prowlarr'], [], { declared: () => false, links: [{ from: 'sonarr', to: 'prowlarr', gone: true }] }), 'sonarr')),
    ['prowlarr:installed', 'bazarr:get']);
}));

// ─── Connect: the approval, the pair named by its two apps ───

function approveRoute(suggestionForPair: (from: string, to: string) => Promise<unknown>, connected: string[]) {
  return loadSuggestionsRoute({
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}), requireAdmin: async () => ({}) },
    '@/lib/bridges/suggestions': {
      listSuggestions: async () => [], forgetBridgeSuggestion: async () => {}, dismissSuggestion: async () => {}, suggestionForPair,
    },
    '@/lib/bridges/manager': { connectApps: async (from: string, to: string) => {
      connected.push(`${from}>${to}`);
      return { bridge: { id: `${from}-to-${to}`, active: true }, activated: true };
    } },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => Promise<unknown>) => work() },
    '@/lib/http/lifecycle-busy': { lifecycleBusyResponse: () => null },
    '@/lib/market/install-tracker': { logOperationFailure: () => {} },
  });
}

test('Connect approves the pair it names, stored suggestion or not, and nothing else', async () => {
  const connected: string[] = [];
  const route = approveRoute(async (from, to) => (from === 'sonarr' && to === 'prowlarr'
    ? { id: 'bridge-sonarr-prowlarr', type: 'bridge', fromAppId: 'sonarr', targetAppId: 'prowlarr', dismissed: true }
    : null), connected);
  const post = (body: unknown) => route.POST({ json: async () => body });
  assert.deepEqual(await post({ action: 'approve', from: 'sonarr', to: 'prowlarr' }),
    { status: 200, body: { ok: true, bridgeId: 'sonarr-to-prowlarr', state: 'connected' } });
  assert.deepEqual(connected, ['sonarr>prowlarr']);
  const refused = await post({ action: 'approve', from: 'prowlarr', to: 'sonarr' });
  assert.equal(refused.status, 404);
  assert.match(refused.body.error, /prowlarr does not connect to sonarr/);
  assert.equal((await post({ action: 'approve', from: '../x', to: 'sonarr' })).status, 400);
  assert.equal((await post({ action: 'dismiss', from: 'sonarr', to: 'prowlarr' })).status, 400, 'only approve takes a pair');
  assert.deepEqual(connected, ['sonarr>prowlarr']);
});

test('the pair to approve is the stored suggestion, else what the installed consumer connects to', async () => {
  const installed: Record<string, { wants?: unknown[]; provides?: unknown[] }> = {
    sonarr: { wants: [{ appId: 'prowlarr', name: 'Prowlarr', scope: 'service' }] },
    prowlarr: { provides: [{ type: 'indexer', scope: 'service' }] },
    search: { wants: [{ type: 'search-engine', name: 'Search engine', scope: 'user' }] },
    searxng: { provides: [{ type: 'search-engine', scope: 'service' }] },
    whoogle: { provides: [{ type: 'search-engine', scope: 'service' }] },
  };
  const bridges: Array<{ from: string; to: string }> = [];
  const suggestions = load('src/lib/bridges/suggestions.ts', {
    '../market/metadata': { listReadableInstalledApps: async () => Object.keys(installed).map((appId) => ({ appId })) },
    '../market/frozen-manifest': { readInstalledAppManifest: async (id: string) => ({ wants: installed[id]?.wants ?? [], provides: installed[id]?.provides ?? [] }) },
    '../health/notification-bridge': {},
    './store': { loadBridges: async () => bridges },
    './atomic-json-store': {},
  });
  const sonarr = await suggestions.suggestionForPair('sonarr', 'prowlarr');
  assert.equal(sonarr.id, 'bridge-sonarr-prowlarr');
  assert.equal(sonarr.scope, 'service');
  assert.equal((await suggestions.suggestionForPair('search', 'searxng')).scope, 'user', 'a type it provides');
  assert.equal(await suggestions.suggestionForPair('prowlarr', 'sonarr'), null, 'the other way round is not asked for');
  assert.equal(await suggestions.suggestionForPair('sonarr', 'bazarr'), null, 'not installed');
  // A type Search already takes from SearXNG: a second provider is Settings' switch, not a second connection.
  assert.ok(await suggestions.suggestionForPair('search', 'whoogle'));
  bridges.push({ from: 'search', to: 'searxng' });
  assert.equal(await suggestions.suggestionForPair('search', 'whoogle'), null, 'a second provider of a type');
  assert.ok(await suggestions.suggestionForPair('search', 'searxng'), 'the provider it has');
});

test('the app page shows Works with and Add to this app from the detail API, in every language', () => {
  const page = readFileSync(path.join(root, 'src/app/market/[appId]/page.tsx'), 'utf8');
  assert.match(page, /data\.worksWith/);
  assert.match(page, /data\.packs/);
  // A pack that has just installed every member leaves `packs`; its row stays with the result, not a vanished section.
  assert.match(page, /const shownPacks = donePack \? \[\.\.\.packs, donePack\] : packs/);
  // Done when it finished cleanly; one that left something undone stays with that list instead, and no button.
  assert.match(page, /const succeeded = done && !bundleResult\?\.failed;/);
  assert.match(page, /succeeded \? bundleResult\?\.message/);
  assert.match(page, /\{succeeded \? <CheckCircle2[^}]*\/> : done \? null : \(/);
  // A connection whose setup failed: what Settings says, with the reason, and Try again (the same activation).
  assert.match(page, /peer\.state === 'setup-failed' \? \(\s*<Button[^>]*onClick=\{\(\) => void retryPeer\(peer\)\}/);
  assert.match(page, /authenticatedFetch\(`\/api\/bridges\/\$\{encodeURIComponent\(connection\.bridgeId!\)\}`, \{\s*method: 'PATCH',[\s\S]*?body: JSON\.stringify\(\{ action: 'activate' \}\)/);
  const english = JSON.parse(readFileSync(path.join(root, 'messages/en.json'), 'utf8')).marketStore;
  for (const language of ['de', 'es', 'fr', 'ru']) {
    const messages = JSON.parse(readFileSync(path.join(root, `messages/${language}.json`), 'utf8')).marketStore;
    for (const group of ['worksWith', 'packs']) {
      assert.deepEqual(Object.keys(messages[group] ?? {}).sort(), Object.keys(english[group]).sort(), `${language} ${group}`);
    }
  }
});
