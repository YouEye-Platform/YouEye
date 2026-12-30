import { appTabFromLink } from '../src/components/settings-shell/app-tabs';
// The redesigned app page had no place for connections, so a suggested connection (Nextcloud → ONLYOFFICE
// Docs) could only be approved with `youeye app connect`. The page now has a Connections section (connections with
// Disconnect, suggestions with Approve and Dismiss) and the app's row in the list counts what waits for approval.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { englishInterfaceSource } from './helpers/localized-source.mjs';
import {
  approvableCount, connectionState, grantHosts, linkState, linkTitle, pendingSuggestionsFor, shownLinks, suggestionNames, switchTargets,
  type AppConnection, type AppLink, type ConnectionSuggestion,
} from '../src/components/settings-shell/app-connections-model';
import { createSuggestionsStore } from '../src/components/settings-shell/connection-suggestions-store';
import { load, loadSuggestionsRoute } from './fixtures/market-world';

const ROOT = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (p: string) => englishInterfaceSource(readFileSync(join(ROOT, p), 'utf8'));

const suggestion = (over: Partial<ConnectionSuggestion>): ConnectionSuggestion => ({
  id: 'bridge-nextcloud-onlyoffice', type: 'bridge', fromAppId: 'nextcloud', fromAppName: 'nextcloud',
  targetAppId: 'onlyoffice', targetAppName: 'ONLYOFFICE Docs', targetInstalled: true, scope: 'service', dismissed: false,
  ...over,
});

test('both apps of a suggestion list it; dismissed, internet and other apps\' suggestions are not theirs', () => {
  const all = [
    suggestion({}),
    suggestion({ id: 'bridge-nextcloud-collabora', targetAppId: 'collabora', dismissed: true }),
    suggestion({ id: 'internet-nextcloud', type: 'internet', targetAppId: undefined }),
    suggestion({ id: 'bridge-openwebui-searxng', fromAppId: 'openwebui', targetAppId: 'searxng' }),
  ];
  assert.deepEqual(pendingSuggestionsFor('nextcloud', all).map((s) => s.id), ['bridge-nextcloud-onlyoffice']);
  assert.deepEqual(pendingSuggestionsFor('onlyoffice', all).map((s) => s.id), ['bridge-nextcloud-onlyoffice']);
  assert.deepEqual(pendingSuggestionsFor('searxng', all).map((s) => s.id), ['bridge-openwebui-searxng']);
  assert.deepEqual(pendingSuggestionsFor('immich', all), []);
});

test("the row's count is what can be approved now: a suggestion waiting for its target to be installed is not", () => {
  const all = [suggestion({}), suggestion({ id: 'bridge-nextcloud-whiteboard', targetAppId: 'whiteboard', targetInstalled: false })];
  assert.equal(approvableCount('nextcloud', all), 1);
  assert.equal(approvableCount('whiteboard', all), 0);
  assert.equal(approvableCount('nextcloud', []), 0);
});

test("a suggestion shows the installed apps' own names, the stored name only for an app that is not installed", () => {
  const installed: Record<string, string> = { nextcloud: 'Nextcloud', onlyoffice: 'ONLYOFFICE Docs' };
  const names = (id: string) => installed[id];
  // A reverse suggestion stores the consumer's id as its name.
  assert.deepEqual(suggestionNames(suggestion({}), names), { from: 'Nextcloud', to: 'ONLYOFFICE Docs' });
  // A type-based one stores the want's label for the provider.
  assert.deepEqual(suggestionNames(suggestion({ targetAppId: 'onlyoffice', targetAppName: 'Office editor' }), names).to, 'ONLYOFFICE Docs');
  assert.deepEqual(suggestionNames(suggestion({ targetAppId: 'whiteboard', targetAppName: 'Whiteboard', targetInstalled: false }), names),
    { from: 'Nextcloud', to: 'Whiteboard' });
  assert.deepEqual(suggestionNames(suggestion({ fromAppName: undefined, fromAppId: 'gone' }), names).from, 'gone');
});

test('the section approves, dismisses and disconnects through the existing APIs, admin only', () => {
  const c = read('src/components/settings-shell/app-connections.tsx');
  assert.match(c, /<AppSection id="connections" title="Connections"/);
  assert.match(c, /JSON\.stringify\(\{ action: "approve", id: s\.id \}\)/);
  assert.match(c, /JSON\.stringify\(\{ action: "dismiss", id: s\.id \}\)/);
  assert.match(c, /fetch\(`\/api\/bridges\/\$\{encodeURIComponent\(c\.id\)\}`, \{\s*method: "DELETE"/);
  // Every change carries the CSRF token the admin APIs require.
  assert.equal((c.match(/"X-CSRF-Token": csrf/g) ?? []).length, 7);
  // Disconnect asks first; approval is offered only when the target is installed.
  assert.match(c, /<ConfirmDialog/);
  assert.match(c, /\{installed && \(\s*<Button size="sm" onClick=\{\(\) => void approve\(s\)\}/);
  // A failure stays beside its row with the server's reason, and the lists are read again either way (the change
  // may have been made elsewhere, or half made).
  assert.match(c, /if \(!res\.ok\) \{\s*lost\.failed\(\{ key: target\.id, error: await failureReason\(res\), answer: res, made \}\);\s*\} else await done\?\.\(res\);\s*(\/\/[^\n]*\n\s*)*await load\(\);/);
  // An approval that restarted an app to finish the connection says so under the new connection.
  assert.match(c, /if \(typeof answer\?\.bridgeId === "string" && apps\.length > 0\) setRestartNotice\(\{ id: answer\.bridgeId, apps \}\)/);
  assert.match(c, /\{restartedFor\(c\.id\)\}/);
  assert.match(c, /Connections could not be loaded\. Try again later\./);
  // Each button is described by its row's title (both apps' names).
  assert.equal((c.match(/aria-describedby=\{titleId\(/g) ?? []).length, 10);
  // Add your key carries it too (the form's own request).
  assert.match(c, /method: "PUT",\s*headers: \{ "Content-Type": "application\/json", "X-CSRF-Token": await csrfToken\(\) \}/);

  const page = read('src/components/settings-shell/apps-client.tsx');
  assert.match(page, /\{isAdmin && isUserApp && \(\s*<AppConnections/);
  assert.deepEqual(appTabFromLink('network', '', { hasOwnSettings: true }), { tab: 'connections', section: 'connections' });
  assert.match(page, /onWaitingChange=\{setWaiting\}/);
  assert.match(c, /onWaitingChange\?\.\(approvableCount\(appId, read.suggestions\)\)/);
  // The list row names the waiting count.
  assert.match(page, /approvableCount\(app\.id, suggestions\)/);
  // Only administrators decide suggestions; anyone else does not ask for them. The list reads them through the
  // page's shared store, which the section reads again after each change.
  assert.match(page, /if \(!isAdmin\) return;\s*const unsubscribe = connectionSuggestions\.subscribe\(setSuggestions\);\s*void connectionSuggestions\.refresh\(\);\s*return unsubscribe;/);
  assert.match(c, /connectionSuggestions\.refresh\(\),/);
  assert.doesNotMatch(c, /fetch\("\/api\/suggestions", \{ cache/);
});

test('the orphaned embed panel is gone', () => {
  assert.equal(existsSync(join(ROOT, 'src/app/embed/app-network')), false);
});

// One suggestion shows on both of its apps' rows; the count was read once when the list mounted.
test('one read of the shared store updates every view, and both apps\' counts are right after one approve', async () => {
  let reads = 0;
  let stored = [suggestion({})];
  const store = createSuggestionsStore(async () => {
    reads++;
    const body = JSON.stringify(stored); // what the server has when the read starts
    await new Promise((r) => setTimeout(r, 2));
    return new Response(body);
  });
  const seen: string[] = [];
  const unsubscribe = store.subscribe((list) => seen.push(`list ${approvableCount('nextcloud', list)}/${approvableCount('onlyoffice', list)}`));
  await store.refresh();
  assert.deepEqual(seen, ['list 1/1'], 'the suggestion counts on both of its apps\' rows');
  stored = []; // approved on Nextcloud's page
  assert.deepEqual(await store.refresh(), []);
  assert.equal(reads, 2);
  assert.deepEqual(seen, ['list 1/1', 'list 0/0'], 'both rows are right after the one approve');
  // A change that lands while a read runs: the refresh after it gets a read of its own, after the running one; the
  // calls made meanwhile share that one.
  stored = [suggestion({ id: 'bridge-nextcloud-collabora', targetAppId: 'collabora' })];
  const running = store.refresh();
  stored = [];
  const [after, alsoAfter] = await Promise.all([store.refresh(), store.refresh()]);
  assert.deepEqual((await running)?.map((s) => s.id), ['bridge-nextcloud-collabora']);
  assert.deepEqual(after, [], 'the read after the change sees it');
  assert.equal(after, alsoAfter, 'shared');
  assert.equal(reads, 4, 'the running read, then one more');
  assert.deepEqual(store.current(), []);
  unsubscribe();
  const failing = createSuggestionsStore(async () => new Response('', { status: 500 }));
  assert.equal(await failing.refresh(), null);
  assert.deepEqual(failing.current(), []);
});

test('a grant names its hosts, or none for any host', () => {
  const grant = (over: object) => ({ id: 'internet-notes', appId: 'notes', hosts: [], blanket: false, ...over });
  assert.equal(grantHosts(grant({ hosts: ['api.example.test', 'cdn.example.test'] })), 'api.example.test, cdn.example.test');
  assert.equal(grantHosts(grant({})), null);
  assert.equal(grantHosts(grant({ hosts: ['api.example.test'], blanket: true })), null);
});

// The removed embed page held the only Revoke for an internet grant; the section lists them again.
test('the section lists the app\'s internet grants with Revoke, after a confirmation', () => {
  const c = read('src/components/settings-shell/app-connections.tsx');
  assert.match(c, /fetch\(`\/api\/internet-grants\?appId=\$\{encodeURIComponent\(appId\)\}`/);
  assert.match(c, /fetch\(`\/api\/internet-grants\/\$\{encodeURIComponent\(g\.id\)\}`, \{\s*method: "DELETE"/);
  assert.match(c, /onClick=\{\(\) => setConfirm\(\{ kind: "revoke", grant: g \}\)\}/);
  assert.match(c, /else if \(c\?\.kind === "revoke"\) void revoke\(c\.grant\);/);
  assert.match(c, /\{appName\} may reach the internet/);
});

function revokeRoute(grants: Array<{ id: string; appId: string }>, options: { asks?: Record<string, boolean>; bridge?: boolean; natFails?: boolean; records?: Record<string, { internet?: boolean; lanAccess?: boolean }> } = {}) {
  const calls: string[] = [];
  const route = load('src/app/api/internet-grants/[id]/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}) },
    '@/lib/http/lifecycle-busy': { userOperationResponse: async (_label: string, work: () => Promise<unknown>) => {
      try { return await work(); } catch { return { body: { error: 'failed' }, status: 500 }; }
    } },
    '@/lib/bridges/internet-store': {
      getInternetGrant: async (id: string) => grants.find((g) => g.id === id) ?? null,
      deleteInternetGrant: async (id: string) => { calls.push(`delete ${id}`); },
    },
    '@/lib/incus/app-network': {
      getAppBridgeName: async (appId: string) => (options.bridge === false ? null : `yeapp-${appId}`),
      setAppNetworkNAT: async (appId: string, on: boolean) => { if (options.natFails) throw new Error('incus'); calls.push(`nat ${appId} ${on}`); },
    },
    '@/lib/market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => {
      if (!(appId in (options.asks ?? {}))) throw new Error('unreadable');
      return { containers: [{ network: options.asks![appId] ? 'internet' : 'isolated' }] };
    } },
    '@/lib/bridges/manager': { pushConnectionsToUI: async (appId: string) => { calls.push(`push ${appId}`); } },
    '@/lib/market/metadata': {
      readInstallMetadata: async (appId: string) => (options.records?.[appId] ? { appId, ...options.records[appId] } : null),
      saveInstallMetadata: async (meta: { appId: string; internet?: boolean }) => { calls.push(`record ${meta.appId} internet ${meta.internet}`); },
    },
    '@/lib/market/update-admission': { withAppLifecycle: async (_appId: string, work: () => Promise<unknown>) => work() },
    '@/lib/market/app-lan-access': { applyRecordedReach: async (meta: { appId: string; internet?: boolean; lanAccess?: boolean }) => {
      calls.push(`reach ${meta.appId} internet ${meta.internet} lan ${meta.lanAccess}`);
    } },
  });
  const revoke = (id: string) => route.DELETE({}, { params: Promise.resolve({ id }) });
  return { revoke, calls };
}

test('revoking a grant turns NAT off, unless the app asks for the internet itself; a failure keeps the grant', async () => {
  const grants = [{ id: 'internet-notes', appId: 'notes' }, { id: 'internet-immich', appId: 'immich' }, { id: 'internet-gone', appId: 'gone' }];
  const f = revokeRoute(grants, { asks: { notes: false, immich: true } });
  const notes = await f.revoke('internet-notes');
  assert.deepEqual([notes.status, notes.body], [200, { ok: true, internet: false }]);
  const immich = await f.revoke('internet-immich');
  assert.deepEqual([immich.status, immich.body], [200, { ok: true, internet: true }]);
  assert.equal((await f.revoke('internet-none')).status, 404);
  assert.deepEqual(f.calls, ['nat notes false', 'delete internet-notes', 'push notes', 'delete internet-immich', 'push immich']);

  const removed = revokeRoute(grants, { bridge: false });
  assert.equal((await removed.revoke('internet-gone')).status, 200);
  assert.deepEqual(removed.calls, ['delete internet-gone', 'push gone'], 'an app with no bridge has no NAT to change');

  const failing = revokeRoute(grants, { asks: { notes: false }, natFails: true });
  assert.equal((await failing.revoke('internet-notes')).status, 500);
  assert.deepEqual(failing.calls, [], 'the grant stays recorded, so it can be revoked again');

  // A record that holds the internet choice only loses it: the record first, then its policy and NAT together
  // (an app allowed on the home network keeps NAT and rejects the internet), so the reconciler keeps them.
  const recorded = revokeRoute(grants, { asks: { notes: false, immich: false }, records: { notes: { internet: true }, immich: { internet: true, lanAccess: true } } });
  assert.deepEqual((await recorded.revoke('internet-notes')).body, { ok: true, internet: false });
  assert.deepEqual((await recorded.revoke('internet-immich')).body, { ok: true, internet: false });
  assert.deepEqual(recorded.calls, [
    'record notes internet false', 'reach notes internet false lan undefined', 'delete internet-notes', 'push notes',
    'record immich internet false', 'reach immich internet false lan true', 'delete internet-immich', 'push immich',
  ]);
  // A stale grant never gives the internet to an app installed without it, even one whose manifest asks for it.
  const kept = revokeRoute(grants, { asks: { notes: true }, records: { notes: { internet: false, lanAccess: false } } });
  assert.deepEqual((await kept.revoke('internet-notes')).body, { ok: true, internet: false });
  assert.deepEqual(kept.calls, ['delete internet-notes', 'push notes']);
});

test('grants are no longer made: the POST is gone and nothing creates one', () => {
  const route = readFileSync(join(ROOT, 'src/app/api/internet-grants/route.ts'), 'utf8');
  assert.doesNotMatch(route, /export async function POST/);
  assert.doesNotMatch(readFileSync(join(ROOT, 'src/lib/bridges/internet-store.ts'), 'utf8'), /createInternetGrant/);
});

// The removed embed page held the only provider switch for a want by type; the section
// offers it again, and the server switches in one request.
const connection = (over: Partial<AppConnection>): AppConnection => ({
  id: 'reader-to-search-a', from: 'reader', to: 'search-a', direction: 'one-way', active: true, ...over,
});

test('a connection that fills a want by type offers the other installed providers, on the consumer\'s page only', () => {
  const choices = [{
    type: 'search-engine', name: 'Search engine', connected: ['search-a'],
    providers: [{ appId: 'search-a', name: 'Search A' }, { appId: 'search-b', name: 'Search B' }, { appId: 'search-c', name: 'Search C' }],
  }];
  const toA = connection({});
  assert.deepEqual(switchTargets('reader', toA, choices, [toA]).map((p) => p.appId), ['search-b', 'search-c']);
  // A provider the app is already connected to is not offered (the admin approved both).
  const toC = connection({ id: 'reader-to-search-c', to: 'search-c' });
  assert.deepEqual(switchTargets('reader', toA, choices, [toA, toC]).map((p) => p.appId), ['search-b']);
  // The provider's page shows the connection without a switch; a connection outside the want has none.
  assert.deepEqual(switchTargets('search-a', toA, choices, [toA]), []);
  assert.deepEqual(switchTargets('reader', connection({ id: 'reader-to-mail', to: 'mail' }), choices, [toA]), []);
  // A provider that fills two of the app's wants: only one that fills both is offered.
  const images = { type: 'images', name: 'Images', connected: ['search-a'], providers: [{ appId: 'search-a', name: 'Search A' }, { appId: 'search-c', name: 'Search C' }] };
  assert.deepEqual(switchTargets('reader', toA, [...choices, images], [toA]).map((p) => p.appId), ['search-c']);
  // One provider only: nothing to switch to.
  assert.deepEqual(switchTargets('reader', toA, [{ ...choices[0], providers: choices[0].providers.slice(0, 1) }], [toA]), []);
  // A want that takes every provider (`many`): each is its own connection, never switched for another.
  assert.deepEqual(switchTargets('reader', toA, [{ ...choices[0], many: true }], [toA]), []);
});

test('the section reads the providers and switches with one request, after a confirmation', () => {
  const c = read('src/components/settings-shell/app-connections.tsx');
  assert.match(c, /fetch\(`\/api\/bridges\/providers\?appId=\$\{encodeURIComponent\(appId\)\}`/);
  assert.match(c, /fetch\("\/api\/bridges\/switch", \{\s*method: "POST",[\s\S]*?body: JSON\.stringify\(\{ from: c\.from, replaces: c\.to, to \}\),/);
  assert.match(c, /const others = switchTargets\(appId, c, choices, connections\);/);
  // The providers only add "Use …": a failed read keeps the rest of the section.
  assert.match(c, /\{ cache: "no-store" \}\)\.catch\(\(\) => null\),/);
  // Links have their own rows: a failed read shows none, and the network connections and grants stay.
  assert.match(c, /fetch\(`\/api\/bridges\/links\?appId=\$\{encodeURIComponent\(appId\)\}`, \{ cache: "no-store" \}\)\.catch\(\(\) => null\),/);
  assert.match(c, /if \(!bridgesRes\.ok \|\| !grantsRes\.ok \|\| !all\) return null;/);
  assert.match(c, /const links = linksRes\?\.ok \? await linksRes\.json\(\)\.catch\(\(\) => null\) : null;/);
  assert.match(c, /const providers = providersRes\?\.ok \? await providersRes\.json\(\)\.catch\(\(\) => null\) : null;/);
  // A half-made switch (new connected, old kept) shows the server's words alone, not "could not be changed".
  assert.match(c, /partial: body\?\.code === "previous_still_connected"/);
  assert.match(c, /onClick=\{\(\) => setConfirm\(\{ kind: "switch", connection: c, to: p\.appId \}\)\}/);
  assert.match(c, /else if \(c\?\.kind === "switch"\) void switchTo\(c\.connection, c\.to\);/);
  assert.match(c, /Let \{appName\} use \{label\(confirm\.to\)\} instead of \{label\(confirm\.connection\.to\)\}\?/);
  assert.match(c, /If \{label\(confirm\.to\)\} cannot be connected, \{appName\} keeps using \{label\(confirm\.connection\.to\)\}\./);
  assert.match(c, /Use \{label\(p\.appId\)\}/);
});

type World = {
  installed: string[];
  provides: Record<string, string[]>;
  wants: Record<string, Array<{ appId?: string; type?: string; name: string; many?: true; link?: true }>>;
  bridges: Array<{ id: string; from: string; to: string; active?: boolean }>;
  connectFails?: 'throw' | 'inactive' | 'setup';
  deleteFails?: string;
};

function providersModule(world: World) {
  const calls: string[] = [];
  const mod = load('src/lib/bridges/providers.ts', {
    '../market/metadata': { listReadableInstalledApps: async () => world.installed.map((appId) => ({ appId })) },
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => ({ metadata: { name: appId.toUpperCase() } }) },
    './store': { loadBridges: async () => world.bridges.map((b) => ({ active: true, ...b })) },
    './suggestions': {
      installedWants: async (m: { appId: string }) => world.wants[m.appId] ?? [],
      installedProvides: async (m: { appId: string }) => (world.provides[m.appId] ?? []).map((type) => ({ type, scope: 'user' })),
      wantResolvesToApp: (want: { appId?: string; type?: string; link?: true }, target: string, provides: Array<{ type: string }> = []) =>
        (want.link ? false : want.appId ? want.appId === target : !!want.type && provides.some((p) => p.type === want.type)),
      forgetBridgeSuggestion: async (from: string, to: string) => { calls.push(`unsuggest bridge-${from}-${to}`); },
      suggestAgainAfterDisconnect: async (from: string, to: string) => { calls.push(`suggest ${from}-${to}`); return true; },
    },
    './disconnect': { endConnection: async (bridge: { id: string; from: string; to: string }, end: (id: string) => Promise<unknown>) => {
      calls.push(`remember ${bridge.from}-${bridge.to}`); return end(bridge.id); } },
    './manager': {
      connectApps: async (from: string, to: string, by: string) => {
        calls.push(`connect ${from}-to-${to} ${by}`);
        const id = `${from}-to-${to}`;
        if (!world.bridges.some((b) => b.id === id)) world.bridges.push({ id, from, to, active: false });
        if (world.connectFails === 'throw') throw new Error('activation failed');
        if (world.connectFails === 'setup') return { bridge: { id }, activated: true, setupFailed: { step: 'connect step 2 (http)', reason: 'HTTP 401: bad key' } };
        return { bridge: { id }, activated: world.connectFails !== 'inactive' };
      },
      deleteBridge: async (id: string) => {
        calls.push(`delete ${id}`);
        if (world.deleteFails === id) throw new Error('remove steps failed');
        world.bridges = world.bridges.filter((b) => b.id !== id);
        return true;
      },
      pushConnectionsToUI: async (appId: string) => { calls.push(`push ${appId}`); },
    },
  });
  return { mod, calls };
}

const searchWorld = (over: Partial<World> = {}): World => ({
  installed: ['reader', 'search-a', 'search-b', 'mail'],
  provides: { 'search-a': ['search-engine'], 'search-b': ['search-engine'], mail: ['smtp'] },
  wants: { reader: [{ type: 'search-engine', name: 'Search engine' }, { appId: 'mail', name: 'Mail' }] },
  bridges: [{ id: 'reader-to-search-a', from: 'reader', to: 'search-a' }, { id: 'reader-to-mail', from: 'reader', to: 'mail' }],
  ...over,
});

test('the providers of an app\'s wants by type, with the ones it is connected to', async () => {
  const { mod } = providersModule(searchWorld());
  assert.deepEqual(await mod.providerChoices('reader'), [{
    type: 'search-engine', name: 'Search engine', connected: ['search-a'],
    providers: [{ appId: 'search-a', name: 'SEARCH-A' }, { appId: 'search-b', name: 'SEARCH-B' }],
  }]);
  assert.deepEqual(await mod.providerChoices('search-a'), [], 'wants nothing by type');
  assert.deepEqual(await mod.providerChoices('gone'), [], 'not installed');
  // `many` is said; a link by type is no network connection and is not listed.
  const many = providersModule(searchWorld({ wants: { reader: [
    { type: 'search-engine', name: 'Search engine', many: true }, { type: 'page', name: 'Pages', link: true },
  ] }, provides: { 'search-a': ['search-engine', 'page'], 'search-b': ['search-engine'] } }));
  assert.deepEqual((await many.mod.providerChoices('reader')).map((c: { type: string; many?: true }) => [c.type, c.many]), [['search-engine', true]]);
  // And a switch of such a want is refused: connect the other provider as well.
  const refused = await many.mod.switchProvider('reader', 'search-a', 'search-b');
  assert.deepEqual([refused.outcome, refused.status], ['refused', 400]);
  assert.match(refused.error, /uses every app that provides this/);
  assert.deepEqual(many.calls, []);
});

test('a switch connects the new provider first, then disconnects the old one', async () => {
  const world = searchWorld();
  const { mod, calls } = providersModule(world);
  assert.deepEqual(await mod.switchProvider('reader', 'search-a', 'search-b'), { outcome: 'switched', bridgeId: 'reader-to-search-b', suggested: true });
  assert.deepEqual(calls, [
    'connect reader-to-search-b settings', 'unsuggest bridge-reader-search-b', 'remember reader-search-a', 'delete reader-to-search-a', 'suggest reader-search-a', 'push reader',
  ]);
  assert.deepEqual(world.bridges.map((b) => b.id).sort(), ['reader-to-mail', 'reader-to-search-b']);
});

test('a failed switch leaves the app with the provider it had', async () => {
  // A new connection whose connect file failed counts as not made: the app would not use the new provider.
  for (const fails of ['throw', 'inactive', 'setup'] as const) {
    const world = searchWorld({ connectFails: fails });
    const { mod, calls } = providersModule(world);
    const result = await mod.switchProvider('reader', 'search-a', 'search-b');
    assert.equal(result.outcome, 'not-connected', fails);
    assert.match(result.error, /^READER could not be connected to SEARCH-B, so it still uses SEARCH-A\./);
    if (fails === 'setup') assert.match(result.error, /Its setup failed: HTTP 401: bad key$/);
    // The failed new record goes; the old connection is not touched.
    assert.deepEqual(calls, ['connect reader-to-search-b settings', 'delete reader-to-search-b'], fails);
    assert.deepEqual(world.bridges.map((b) => b.id), ['reader-to-search-a', 'reader-to-mail'], fails);
  }
  // A connection to the new provider that was there before the switch is not deleted by its failure.
  const both = searchWorld({ connectFails: 'throw' });
  both.bridges.push({ id: 'reader-to-search-b', from: 'reader', to: 'search-b', active: false });
  const kept = providersModule(both);
  assert.equal((await kept.mod.switchProvider('reader', 'search-a', 'search-b')).outcome, 'not-connected');
  assert.deepEqual(kept.calls, ['connect reader-to-search-b settings']);

  // The failed new record cannot be deleted either: the answer names it.
  const leftover = providersModule(searchWorld({ connectFails: 'throw', deleteFails: 'reader-to-search-b' }));
  const half = await leftover.mod.switchProvider('reader', 'search-a', 'search-b');
  assert.equal(half.outcome, 'not-connected');
  assert.match(half.error, /The unfinished connection to SEARCH-B is still listed: disconnect it here\./);

  // The old one cannot be removed: both stay, and the answer says so.
  const stuck = providersModule(searchWorld({ deleteFails: 'reader-to-search-a' }));
  const result = await stuck.mod.switchProvider('reader', 'search-a', 'search-b');
  assert.equal(result.outcome, 'previous-kept');
  assert.match(result.error, /READER uses SEARCH-B now, but SEARCH-A could not be disconnected/);
  assert.deepEqual(stuck.calls, ['connect reader-to-search-b settings', 'unsuggest bridge-reader-search-b', 'remember reader-search-a', 'delete reader-to-search-a']);
});

test('a switch the app cannot make changes nothing', async () => {
  const cases: Array<[string, string, string, number]> = [
    ['reader', 'search-a', 'search-a', 400], // the same provider
    ['reader', 'search-a', 'mail', 400], // does not provide the type
    ['reader', 'mail', 'search-b', 400], // the old connection fills a want by app id
    ['reader', 'search-b', 'search-a', 409], // not connected to the one it replaces
    ['reader', 'search-a', 'search-z', 404], // not installed
    ['gone', 'search-a', 'search-b', 404],
  ];
  for (const [from, replaces, to, status] of cases) {
    const { mod, calls } = providersModule(searchWorld());
    const result = await mod.switchProvider(from, replaces, to);
    assert.deepEqual([result.outcome, result.status], ['refused', status], `${from} ${replaces} → ${to}`);
    assert.deepEqual(calls, []);
  }
  // The old provider fills two wants (by type and by name, or two types): the new one must fill both.
  for (const world of [
    searchWorld({ wants: { reader: [{ type: 'search-engine', name: 'Search engine' }, { appId: 'search-a', name: 'Search A' }] } }),
    searchWorld({
      wants: { reader: [{ type: 'search-engine', name: 'Search engine' }, { type: 'images', name: 'Images' }] },
      provides: { 'search-a': ['search-engine', 'images'], 'search-b': ['search-engine'] },
    }),
  ]) {
    const { mod, calls } = providersModule(world);
    const result = await mod.switchProvider('reader', 'search-a', 'search-b');
    assert.deepEqual([result.outcome, result.status], ['refused', 400]);
    assert.match(result.error, /search-b does not provide everything reader uses search-a for/);
    assert.deepEqual(calls, []);
  }
});

function switchRoute(result: unknown) {
  return load('src/app/api/bridges/switch/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}) },
    '@/lib/http/lifecycle-busy': {
      userOperationResponse: async (_label: string, work: () => Promise<unknown>) => work(),
      lifecycleBusyResponse: (error: unknown) => ((error as Error)?.message === 'busy' ? { status: 409 } : null),
    },
    '@/lib/market/install-tracker': { logOperationFailure: () => {} },
    '@/lib/bridges/providers': { switchProvider: async () => result },
    '@/lib/vault/http': { sessionPerson: async () => null },
  });
}

test('the switch route answers each outcome with its status and the server\'s words', async () => {
  const post = (result: unknown, body: unknown = { from: 'reader', replaces: 'search-a', to: 'search-b' }) =>
    switchRoute(result).POST({ json: async () => body });
  assert.deepEqual(await post({ outcome: 'switched', bridgeId: 'reader-to-search-b', suggested: true }),
    { body: { ok: true, bridgeId: 'reader-to-search-b', suggested: true }, status: 200 });
  assert.equal((await post(null, { from: 'reader', to: 'search-b' })).status, 400);
  assert.deepEqual(await post({ outcome: 'refused', status: 409, error: 'not connected' }), { body: { error: 'not connected' }, status: 409 });
  assert.deepEqual(await post({ outcome: 'not-connected', error: 'kept', cause: new Error('incus') }),
    { body: { error: 'kept', code: 'not_connected' }, status: 500 });
  assert.deepEqual(await post({ outcome: 'not-connected', error: 'kept', cause: new Error('busy') }),
    { body: { error: 'kept', code: 'operation_in_progress' }, status: 409 });
  assert.deepEqual(await post({ outcome: 'previous-kept', bridgeId: 'reader-to-search-b', error: 'both', cause: new Error('x') }),
    { body: { error: 'both', code: 'previous_still_connected', bridgeId: 'reader-to-search-b' }, status: 500 });
});

// ─── a connection approved while an app of it is stopped says what it waits for ───

test('a connection that waits for a stopped app says so, by the app\'s name, in every language', () => {
  const connection = (over: Partial<AppConnection>): AppConnection => ({
    id: 'nextcloud-to-onlyoffice', from: 'nextcloud', to: 'onlyoffice', direction: 'one-way', active: true, ...over,
  });
  assert.deepEqual(connectionState(connection({ rewirePending: true, waitingFor: 'onlyoffice' })), { kind: 'waiting-start', app: 'onlyoffice' });
  assert.deepEqual(connectionState(connection({ rewirePending: true, waitingFor: 'nextcloud' })), { kind: 'waiting-start', app: 'nextcloud' });
  // Its deferred wiring runs now.
  assert.deepEqual(connectionState(connection({ rewirePending: true, settingUp: true })), { kind: 'setting-up' });
  // Marked, both apps running (or Incus could not say): its setup runs again when both run.
  assert.deepEqual(connectionState(connection({ rewirePending: true })), { kind: 'rewire' });
  // A stale waitingFor without the mark is not shown.
  assert.deepEqual(connectionState(connection({ waitingFor: 'onlyoffice' })), { kind: 'one-way' });
  assert.deepEqual(connectionState(connection({ active: false })), { kind: 'waiting-install', app: 'onlyoffice' });
  assert.deepEqual(connectionState(connection({ direction: 'both-ways' })), { kind: 'both-ways' });
  // The row shows it with the app's own name ("Waiting for ONLYOFFICE Docs to start"), translated in every catalogue.
  const section = readFileSync(join(ROOT, 'src/components/settings-shell/app-connections.tsx'), 'utf8');
  assert.match(section, /shown\.kind === "waiting-start" \? translateInterface\("mfa76f781e48e", \{ app: label\(shown\.app\) \}\)/);
  assert.match(section, /shown\.kind === "setting-up" \? translateInterface\("m6691a4df856e"\)/);
  for (const language of ['en', 'ru', 'es', 'de', 'fr']) {
    const catalogue = JSON.parse(readFileSync(join(ROOT, 'messages', `${language}.json`), 'utf8'));
    const settingUp: string = catalogue.interface.m6691a4df856e;
    if (language === 'en') assert.equal(settingUp, 'Being set up now that both apps run.');
    else assert.ok(settingUp && settingUp !== 'Being set up now that both apps run.', `${language} is translated`);
    const text: string = catalogue.interface.mfa76f781e48e;
    assert.ok(text && text.includes('{app}'), `${language} names the app`);
    if (language === 'en') assert.equal(text, 'Waiting for {app} to start');
    else assert.notEqual(text, 'Waiting for {app} to start', `${language} is translated`);
  }
});

function approveRoute(
  result: { bridge: Record<string, unknown>; activated: boolean; waitingFor?: string; setupFailed?: { step?: string; reason: string } },
  world: { suggestions?: unknown[]; bridges?: unknown[]; connected?: string[]; removed?: string[] } = {},
) {
  return loadSuggestionsRoute({
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}), requireAdmin: async () => ({}) },
    '@/lib/bridges/suggestions': {
      listSuggestions: async () => world.suggestions
        ?? [{ id: 'bridge-nextcloud-onlyoffice', type: 'bridge', fromAppId: 'nextcloud', targetAppId: 'onlyoffice' }],
      forgetBridgeSuggestion: async (from: string, to: string) => { world.removed?.push(`${from}->${to}`); }, dismissSuggestion: async () => {},
    },
    '@/lib/bridges/manager': {
      connectApps: async (from: string, to: string) => { world.connected?.push(`${from}->${to}`); return result; },
      loadBridges: async () => world.bridges ?? [],
    },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => Promise<unknown>) => work() },
    '@/lib/http/lifecycle-busy': { lifecycleBusyResponse: () => null },
    '@/lib/market/install-tracker': { logOperationFailure: () => {} },
  });
}

test('approving answers whether the connection is wired now, or waits for an app to start or be installed', async () => {
  const approve = (result: Parameters<typeof approveRoute>[0]) =>
    approveRoute(result).POST({ json: async () => ({ action: 'approve', id: 'bridge-nextcloud-onlyoffice' }) });
  const bridge = { id: 'nextcloud-to-onlyoffice', active: true };
  assert.deepEqual((await approve({ bridge, activated: true })).body, { ok: true, bridgeId: 'nextcloud-to-onlyoffice', state: 'connected' });
  assert.deepEqual((await approve({ bridge, activated: false, waitingFor: 'onlyoffice' })).body,
    { ok: true, bridgeId: 'nextcloud-to-onlyoffice', state: 'waiting-start', waitingFor: 'onlyoffice' });
  assert.deepEqual((await approve({ bridge: { ...bridge, active: false }, activated: false })).body,
    { ok: true, bridgeId: 'nextcloud-to-onlyoffice', state: 'waiting-install', waitingFor: 'onlyoffice' });
});

// ─── a connection whose setup file failed says so, with its reason, and can be tried again ───

test('a connection whose last setup failed shows the reason; waiting for a start or a setup running wins', () => {
  const connection = (over: Partial<AppConnection>): AppConnection => ({
    id: 'radarr-to-prowlarr', from: 'radarr', to: 'prowlarr', direction: 'one-way', active: true, ...over,
  });
  const failed = { state: 'failed' as const, at: '2026-12-02T10:00:00.000Z', step: 'connect-prowlarr step 2 (http)', reason: 'API Key is invalid' };
  assert.deepEqual(connectionState(connection({ lastWiring: failed })), { kind: 'setup-failed', reason: 'API Key is invalid', at: failed.at });
  assert.deepEqual(connectionState(connection({ lastWiring: { ...failed, reason: undefined } })), { kind: 'setup-failed', reason: '', at: failed.at });
  // A success, an unknown result (a record from before) and an inactive connection show what they showed before.
  assert.deepEqual(connectionState(connection({ lastWiring: { state: 'ok', at: failed.at } })), { kind: 'one-way' });
  assert.deepEqual(connectionState(connection({})), { kind: 'one-way' });
  assert.deepEqual(connectionState(connection({ active: false, lastWiring: failed })), { kind: 'waiting-install', app: 'prowlarr' });
  // Marked for re-wiring: a stopped app or a running setup says more; with both apps running, the failure does.
  assert.deepEqual(connectionState(connection({ rewirePending: true, waitingFor: 'prowlarr', lastWiring: failed })), { kind: 'waiting-start', app: 'prowlarr' });
  assert.deepEqual(connectionState(connection({ rewirePending: true, settingUp: true, lastWiring: failed })), { kind: 'setting-up' });
  assert.deepEqual(connectionState(connection({ rewirePending: true, lastWiring: failed })), { kind: 'setup-failed', reason: 'API Key is invalid', at: failed.at });
});

test('the row says "Connected, but setup failed" with the reason and offers Try again (the same activation), in every language', () => {
  const c = read('src/components/settings-shell/app-connections.tsx');
  assert.match(c, /shown\.kind === "setup-failed" \? "Connected, but setup failed"/);
  assert.match(c, /\{shown\.reason && <p className="mt-0\.5 text-muted-foreground \[overflow-wrap:anywhere\]">\{shown\.reason\}<\/p>\}/);
  assert.match(c, /const retry = \(c: AppConnection\) => run\(\{ id: c\.id, action: "retry" \}, \(csrf\) => fetch\(`\/api\/bridges\/\$\{encodeURIComponent\(c\.id\)\}`, \{\s*method: "PATCH",[\s\S]*?body: JSON\.stringify\(\{ action: "activate" \}\)/);
  assert.match(c, /\{shown\.kind === "setup-failed" && \(\s*<Button size="sm" onClick=\{\(\) => void retry\(c\)\}/);
  // When it last ran, in the reader's locale: a Try again that fails the same way still shows it ran.
  assert.match(c, /\{lastTried\(shown\.at\) && <p className="mt-0\.5 text-muted-foreground tabular-nums">Last tried \{lastTried\(shown\.at\)\}\.<\/p>\}/);
  assert.match(c, /when\.toLocaleString\(locale, \{ dateStyle: "medium", timeStyle: "short" \}\)/);
  const english: Record<string, string> = {
    m26b783a2ece1: 'Connected, but setup failed',
    m8d4437d19b9e: 'Check that {from} and {to} work, then try again.',
    md5afe78ac488: 'Not everything in this bundle worked',
    mb86b1d2cc7fc: '{app} could not be installed: {error}',
    md8a9501945c8: '{from} is connected to {to}, but setup failed: {reason}',
    mf48e11a365e5: '{from} could not be connected to {to}.',
    m354f56c0e57a: 'Check that both apps work, then open {from} in Settings and select Try again under Connections.',
    m003250c66ea6: 'Last tried {time}.',
    m504894c7fa38: '{from} is connected to {to}, but setup failed.',
  };
  for (const language of ['en', 'ru', 'es', 'de', 'fr']) {
    const catalogue = JSON.parse(readFileSync(join(ROOT, 'messages', `${language}.json`), 'utf8'));
    for (const [key, text] of Object.entries(english)) {
      const translated: string = catalogue.interface[key];
      if (language === 'en') assert.equal(translated, text);
      else assert.ok(translated && translated !== text, `${language} translates ${key}`);
      for (const argument of text.match(/\{\w+\}/g) ?? []) assert.ok(translated.includes(argument), `${language} ${key} keeps ${argument}`);
    }
  }
});

test('the Market approves a pair by its two apps: the suggestion it finds goes with it', async () => {
  const bridge = { id: 'sonarr-to-prowlarr', active: true };
  const asked: string[] = [];
  const world = { suggestions: [] as unknown[], bridges: [], connected: [] as string[], removed: [] as string[] };
  const route = loadSuggestionsRoute({
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}), requireAdmin: async () => ({}) },
    '@/lib/bridges/suggestions': {
      listSuggestions: async () => world.suggestions, dismissSuggestion: async () => {},
      forgetBridgeSuggestion: async (from: string, to: string) => { world.removed.push(`${from}->${to}`); },
      suggestionForPair: async (from: string, to: string) => {
        asked.push(`${from}->${to}`);
        return from === 'sonarr' && to === 'prowlarr' ? { id: 'stored-id', type: 'bridge', fromAppId: from, targetAppId: to } : null;
      },
    },
    '@/lib/bridges/manager': {
      connectApps: async (from: string, to: string) => { world.connected.push(`${from}->${to}`); return { bridge, activated: true }; },
      loadBridges: async () => world.bridges,
    },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => Promise<unknown>) => work() },
    '@/lib/http/lifecycle-busy': { lifecycleBusyResponse: () => null },
    '@/lib/market/install-tracker': { logOperationFailure: () => {} },
  });
  const answer = await route.POST({ json: async () => ({ action: 'approve', from: 'sonarr', to: 'prowlarr' }) });
  assert.deepEqual(answer.body, { ok: true, bridgeId: 'sonarr-to-prowlarr', state: 'connected' });
  assert.deepEqual(world.connected, ['sonarr->prowlarr']);
  assert.deepEqual(world.removed, ['sonarr->prowlarr']);
  // A pair the installed apps do not declare is not found; one that is not two app ids is refused before any lookup.
  assert.equal((await route.POST({ json: async () => ({ action: 'approve', from: 'sonarr', to: 'radarr' }) })).status, 404);
  assert.equal((await route.POST({ json: async () => ({ action: 'approve', from: '../x', to: 'prowlarr' }) })).status, 400);
  assert.deepEqual(asked, ['sonarr->prowlarr', 'sonarr->radarr']);
});

test('approving says when the connection was made but its setup failed, and approving a connected pair sets it up again', async () => {
  const bridge = { id: 'radarr-to-prowlarr', active: true };
  const setupFailed = { step: 'connect-prowlarr step 2 (http)', reason: 'POST /api/v1/applications returned HTTP 400: API Key is invalid' };
  const world = { suggestions: [] as unknown[], bridges: [{ id: 'radarr-to-prowlarr', from: 'radarr', to: 'prowlarr' }], connected: [] as string[], removed: [] as string[] };
  const route = approveRoute({ bridge, activated: true, setupFailed }, world);
  const answer = await route.POST({ json: async () => ({ action: 'approve', id: 'bridge-radarr-prowlarr' }) });
  assert.deepEqual(answer.body, { ok: true, bridgeId: 'radarr-to-prowlarr', state: 'setup-failed', ...setupFailed });
  // No suggestion was waiting (the pair is connected): the same activation ran again, and nothing was removed.
  assert.deepEqual(world.connected, ['radarr->prowlarr']);
  assert.deepEqual(world.removed, []);
  // An id that names neither a suggestion nor a connection is still not found.
  const none = await route.POST({ json: async () => ({ action: 'approve', id: 'bridge-radarr-sonarr' }) });
  assert.equal(none.status, 404);
  assert.deepEqual(world.connected, ['radarr->prowlarr']);
});

test('approving a connected pair again takes the pair from from/to: app ids with dashes make the id ambiguous', async () => {
  // a → b-c and a-b → c have the same suggestion id.
  const world = { suggestions: [] as unknown[], connected: [] as string[], removed: [] as string[],
    bridges: [{ id: 'a-to-b-c', from: 'a', to: 'b-c' }, { id: 'a-b-to-c', from: 'a-b', to: 'c' }] };
  const route = approveRoute({ bridge: { id: 'a-b-to-c', active: true }, activated: true }, world);
  const post = (body: Record<string, unknown>) => route.POST({ json: async () => ({ action: 'approve', id: 'bridge-a-b-c', ...body }) });
  assert.equal((await post({ from: 'a-b', to: 'c' })).status, 200);
  assert.deepEqual(world.connected, ['a-b->c']);
  // The id alone names two connections: neither is guessed.
  assert.equal((await post({})).status, 404);
  // from/to that do not make the id are not taken.
  assert.equal((await post({ from: 'a', to: 'x' })).status, 404);
  assert.deepEqual(world.connected, ['a-b->c']);
});

test('PATCH activate still answers 200 and says how its setup went', async () => {
  const wiring = { state: 'failed', step: 'connect-collabora step 1 (exec)', reason: 'occ exited with 1: Redis server went away' };
  const route = load('src/app/api/bridges/[bridgeId]/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/http/lifecycle-busy': { userOperationResponse: (_label: string, work: () => Promise<unknown>) => work() },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}), requireAdmin: async () => ({}) },
    '@/lib/bridges/store': { getBridge: async () => null },
    '@/lib/bridges/suggestions': { suggestAgainAfterDisconnect: async () => false, forgetBridgeSuggestion: async () => {} }, '@/lib/bridges/disconnect': {},
    '@/lib/bridges/manager': {
      activateBridge: async (id: string) => id === 'gone' ? { bridge: null } : { bridge: { id, active: true }, wiring },
      deactivateBridge: async () => null, deleteBridge: async () => false,
    },
  });
  const params = (bridgeId: string) => ({ params: Promise.resolve({ bridgeId }) });
  const res = await route.PATCH({ json: async () => ({ action: 'activate' }) }, params('nextcloud-to-collabora'));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { bridge: { id: 'nextcloud-to-collabora', active: true }, wiring });
  assert.equal((await route.PATCH({ json: async () => ({ action: 'activate' }) }, params('gone'))).status, 404);
});

test('a disconnect is remembered before the dashboard is told, and answered after that', async () => {
  const calls: string[] = [];
  const route = load('src/app/api/bridges/[bridgeId]/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/http/lifecycle-busy': { userOperationResponse: (_label: string, work: () => Promise<unknown>) => work() },
    '@/lib/auth/rbac': { requireAdminCsrf: async () => ({}), requireAdmin: async () => ({}) },
    '@/lib/bridges/store': { getBridge: async (id: string) => ({ id, from: 'search', to: 'searxng' }) },
    '@/lib/bridges/suggestions': { suggestAgainAfterDisconnect: async (from: string, to: string) => { calls.push(`suggest ${from} ${to}`); return true; } },
    '@/lib/bridges/disconnect': { endConnection: async (bridge: { id: string; from: string; to: string }, end: (id: string) => Promise<unknown>) => {
      calls.push(`remember ${bridge.from} ${bridge.to}`); return end(bridge.id); } },
    '@/lib/bridges/manager': {
      deleteBridge: async (id: string) => { calls.push(`delete ${id}`); return true; },
      deactivateBridge: async (id: string) => { calls.push(`deactivate ${id}`); return { id, from: 'search', to: 'searxng' }; },
      pushConnectionsToUI: async (appId: string) => { await new Promise((resolve) => setTimeout(resolve, 5)); calls.push(`push ${appId}`); },
    },
  });
  const res = await route.DELETE({}, { params: Promise.resolve({ bridgeId: 'search-to-searxng' }) });
  assert.deepEqual(res.body, { ok: true, suggested: true });
  assert.deepEqual(calls, ['remember search searxng', 'delete search-to-searxng', 'suggest search searxng', 'push search']);
  calls.length = 0;
  await route.PATCH({ json: async () => ({ action: 'deactivate' }) }, { params: Promise.resolve({ bridgeId: 'search-to-searxng' }) });
  assert.deepEqual(calls, ['remember search searxng', 'deactivate search-to-searxng', 'push search']);
});

test('nothing is disconnected when that cannot be remembered, and a connection that stays is not noted as disconnected', async () => {
  const world = { unwritable: false, active: true as boolean | null, calls: [] as string[] };
  const { endConnection } = load('src/lib/bridges/disconnect.ts', {
    './store': { getBridge: async () => (world.active === null ? null : { active: world.active }) },
    './suggestions': { rememberDisconnect: async () => {
      if (world.unwritable) throw new Error('read-only');
      world.calls.push('remember');
      return async () => { world.calls.push('take back'); };
    } },
  });
  const bridge = { id: 'search-to-searxng', from: 'search', to: 'searxng' };
  const failing = async () => { world.calls.push('end'); throw new Error('busy'); };
  await assert.rejects(endConnection(bridge, failing), /busy/);
  assert.deepEqual(world.calls, ['remember', 'end', 'take back']);
  // Access is gone already, only its record stayed: the pair is still disconnected.
  for (const active of [false, null]) {
    Object.assign(world, { active, calls: [] });
    await assert.rejects(endConnection(bridge, failing), /busy/);
    assert.deepEqual(world.calls, ['remember', 'end']);
  }
  Object.assign(world, { unwritable: true, calls: [] });
  await assert.rejects(endConnection(bridge, failing), /read-only/);
  assert.deepEqual(world.calls, []);
});

test('a bundle install keeps what it left undone on screen instead of "Done — wired and ready."', async () => {
  const { bundleProblems } = await import('../src/components/market/bundle-outcome');
  const result = {
    bundleId: 'media', members: [{ appId: 'radarr', status: 'already-installed' }, { appId: 'sonarr', status: 'failed', error: 'disk full' }],
    connections: [
      { from: 'radarr', to: 'prowlarr', status: 'setup-failed', error: 'API Key is invalid' },
      { from: 'seerr', to: 'radarr', status: 'failed', error: 'The connection could not be set up' },
      { from: 'sonarr', to: 'prowlarr', status: 'pending' },
      { from: 'lidarr', to: 'prowlarr', status: 'wired' },
    ],
  };
  assert.deepEqual(bundleProblems(JSON.stringify(result)), [
    { kind: 'member', app: 'sonarr', error: 'disk full' },
    { kind: 'setup-failed', from: 'radarr', to: 'prowlarr', reason: 'API Key is invalid' },
    { kind: 'connection', from: 'seerr', to: 'radarr' },
  ]);
  assert.deepEqual(bundleProblems('{"members":[],"connections":[{"from":"a","to":"b","status":"wired"}]}'), []);
  assert.deepEqual(bundleProblems('not json'), []);
  assert.deepEqual(bundleProblems(undefined), []);
  // The one bundle install of the Market's home and an app's page keeps them, and both list them under the bundle.
  const hook = read('src/components/market/bundle-install.tsx');
  assert.match(hook, /if \(evt\.message === 'done' \|\| evt\.message === 'done with failures'\) \{\s*if \(evt\.detail\) problems = bundleProblems\(evt\.detail\);/);
  assert.match(hook, /if \(problems\.length > 0\) \{\s*failed = true;\s*message = "Not everything in this bundle worked";\s*\} else if \(!failed\) \{\s*message = "Done — wired and ready\.";/);
  assert.match(hook, /setBundleResult\(\{ bundleId, failed, message, problems, installed \}\);/);
  // A setup failure without a reason says so without a dangling colon.
  assert.match(hook, /\{problem\.reason\s*\? "\{appName\(problem\.from\)\} is connected to \{appName\(problem\.to\)\}, but setup failed: \{problem\.reason\}"\s*: "\{appName\(problem\.from\)\} is connected to \{appName\(problem\.to\)\}, but setup failed\."\}/);
  assert.match(read('src/app/market/page.tsx'), /\{bundleResult\?\.bundleId === b\.id && bundleResult\.problems\.length > 0 && \(\s*<BundleProblems problems=\{bundleResult\.problems\} appName=\{appName\} \/>/);
  assert.match(read('src/app/market/[appId]/page.tsx'), /\{result && result\.problems\.length > 0 && <BundleProblems problems=\{result\.problems\} appName=\{peerName\} \/>\}/);
});

// ─── Links: made on their own, Turn off / Turn on ───

const pageLink = (over: Partial<AppLink> = {}): AppLink => ({
  id: 'link-home-assistant-to-zigbee2mqtt', from: 'home-assistant', to: 'zigbee2mqtt', entry: 'type:page', on: true, ...over,
});

test('a link is listed on both apps, by whose page is shown; one whose provider is gone is not', () => {
  const link = pageLink();
  assert.deepEqual(shownLinks('home-assistant', [link, pageLink({ id: 'link-home-assistant-to-music', to: 'music', gone: true })]), [link]);
  assert.deepEqual(shownLinks('zigbee2mqtt', [link]), [link]);
  assert.deepEqual(shownLinks('music', [link]), []);
  assert.deepEqual(linkTitle('home-assistant', link), { kind: 'shows-page', to: 'zigbee2mqtt' });
  assert.deepEqual(linkTitle('zigbee2mqtt', link), { kind: 'page-shown-by', from: 'home-assistant' });
  assert.deepEqual(linkTitle('home-assistant', pageLink({ entry: 'app:zigbee2mqtt' })), { kind: 'uses', from: 'home-assistant', to: 'zigbee2mqtt' });
});

test('a link says whether it is set up, waits for its app, failed (with why), or is off', () => {
  const failed = { state: 'failed' as const, at: '2026-12-07T10:00:00.000Z', reason: 'read-only file system' };
  assert.deepEqual(linkState(pageLink({ lastWiring: { state: 'ok', at: failed.at } })), { kind: 'ok' });
  assert.deepEqual(linkState(pageLink()), { kind: 'ok' });
  assert.deepEqual(linkState(pageLink({ pending: 'wire', lastWiring: failed })), { kind: 'waiting' });
  assert.deepEqual(linkState(pageLink({ lastWiring: failed })), { kind: 'failed', reason: 'read-only file system', at: failed.at });
  assert.deepEqual(linkState(pageLink({ on: false })), { kind: 'off' });
  assert.deepEqual(linkState(pageLink({ on: false, pending: 'remove' })), { kind: 'turning-off' });
  assert.deepEqual(linkState(pageLink({ on: false, lastWiring: failed })), { kind: 'off-failed', reason: 'read-only file system', at: failed.at });
});

test('the section lists links with Turn off / Turn on and Try again, never Disconnect or "Use …", in every language', () => {
  const c = read('src/components/settings-shell/app-connections.tsx');
  assert.match(c, /fetch\(`\/api\/bridges\/links\?appId=\$\{encodeURIComponent\(appId\)\}`/);
  assert.match(c, /const turn = \(l: AppLink, on: boolean, action: Busy\["action"\]\) => run\(\{ id: l\.id, action \}, \(csrf\) => fetch\("\/api\/bridges\/links", \{\s*method: "POST",[\s\S]*?body: JSON\.stringify\(\{ from: l\.from, to: l\.to, entry: l\.entry, on \}\)/);
  assert.match(c, /title\.kind === "shows-page" \? "Shows \{label\(title\.to\)\}'s page"/);
  assert.match(c, /title\.kind === "page-shown-by" \? "\{label\(title\.from\)\} shows this page"/);
  assert.match(c, /onClick=\{\(\) => void turn\(l, l\.on, "retry"\)\}/);
  // A link row has no Disconnect (it is made on its own) and no switch (it fills no want by type over the network).
  const rows = c.slice(c.indexOf('{links.map((l) => {'), c.indexOf('{grants.map((g) => {'));
  assert.doesNotMatch(rows, /disconnect|switchTargets|Use \{/);
  const english: Record<string, string> = {
    m3a1ff6a036c3: "Shows {to}'s page",
    m0fe8545ad699: '{from} shows this page',
    mb4d3046932d4: "Set up on its own. The apps don't reach each other over the network.",
    m8ca232ac7a08: 'Set up as soon as {from} is running.',
    m28078ce25d38: 'Turned off.',
    md6f73a3d136a: 'Turned off. Its setup is undone as soon as {from} is running.',
    meaabf74e3210: 'Turned off, but undoing its setup failed',
    m06f0e210b27d: 'Turn off',
    m5a1f096a0d8d: 'Turn on',
    mc136f2c37d55: 'Connections to apps that provide {type}',
  };
  for (const language of ['en', 'ru', 'es', 'de', 'fr']) {
    const catalogue = JSON.parse(readFileSync(join(ROOT, 'messages', `${language}.json`), 'utf8'));
    for (const [key, text] of Object.entries(english)) {
      const translated: string = catalogue.interface[key];
      if (language === 'en') assert.equal(translated, text);
      else assert.ok(translated && translated !== text, `${language} translates ${key}`);
      for (const argument of text.match(/\{\w+\}/g) ?? []) assert.ok(translated.includes(argument), `${language} ${key} keeps ${argument}`);
    }
  }
  // The install dialog names a setup file for connections by type.
  assert.match(read('src/components/market/install-dialog.tsx'), /purpose\.startsWith\('connect-type:'\)\) return "Connections to apps that provide \{purpose\.slice\('connect-type:'\.length\)\}"/);
});
