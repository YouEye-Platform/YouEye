/**
 * Markets and apps by URL from the owner's home network. An address the owner typed and marked as on their home
 * network (or VPN) may be a private one; never one of the box's own (its host's addresses, its bridges), never
 * loopback, link-local, metadata, multicast or reserved. A link ("Add to YouEye") and its preview never get there.
 * The choice is remembered on the market's record and the Added app's entry, so refreshes and updates read alike;
 * records without it read as before (public servers only).
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as publicAddress from '../../shared/public-address';
import { homeNetworkBlockedAddress, refusedAddress, type BoxNetworks } from '../../shared/public-address';
import * as compile from '../src/lib/market/app-format/compile';
import * as format from '../src/lib/market/market-format';
import { openMarketSession } from '../src/lib/market/market-fetch';
import * as routing from '../src/lib/market/update-routing';
import * as urlApp from '../src/lib/market/url-app';
import {
  fetchUrlApp, isBoxInternalHostname, resolveAllowedHost, resolveAppManifestUrl, validateAppUrl, type PinnedGet,
  type ResolvedHost, type UrlFetchDeps,
} from '../src/lib/market/url-app';
import { readBoxNetworks } from '../src/lib/incus/box-networks';
import { appYAML } from './fixtures/app-format';
import { buildFixtureMarket, FAKE_BOX_NETWORKS } from './fixtures/market';
import { load, marketWorld, root, withMarketState } from './fixtures/market-world';

const BOX = FAKE_BOX_NETWORKS;
const HOME = { kind: 'home-network', box: BOX } as const;

// ─── The address policy ─────────────────────────────────────

test('a home-network source may be on a private home or VPN address, never on the box’s own', () => {
  for (const address of [
    '192.168.1.20', '192.168.50.1', '10.1.2.3', '10.0.4.1', '172.16.0.1', '172.31.255.255', '100.64.0.1', '100.101.102.103',
    'fd12:3456::1', 'fc00::1', '::ffff:192.168.1.20', '::ffff:c0a8:114',
    // Public servers stay allowed.
    '93.184.216.34', '2606:4700::1111',
  ]) {
    assert.equal(homeNetworkBlockedAddress(address, BOX), null, `${address} may be a home-network source`);
  }
  for (const [address, reason] of [
    // The box itself: its home network address, its bridges (core and an app's), its IPv6 bridge, loopback.
    ['192.168.1.10', /box's own/], ['::ffff:192.168.1.10', /box's own/], ['10.0.3.1', /box's own/], ['10.0.3.200', /box's own/],
    ['10.210.0.7', /box's own/], ['fd42:0:0:3::5', /box's own/], ['fe80::10', /box's own/], ['127.0.0.1', /box's own/],
    ['127.0.0.2', /loopback/], ['::1', /box's own/], ['::ffff:127.0.0.1', /box's own/],
    // Never a home network's.
    ['169.254.169.254', /metadata/], ['100.100.100.200', /metadata/], ['fd00:ec2::254', /metadata/], ['169.254.10.1', /link-local/],
    ['fe80::1', /link-local/], ['0.0.0.0', /reserved/], ['224.0.0.1', /reserved|multicast/], ['239.255.255.250', /reserved|multicast/],
    ['ff02::1', /reserved|multicast|link-local/], ['240.0.0.1', /reserved/], ['255.255.255.255', /reserved/],
    ['198.18.0.1', /reserved/], ['192.0.2.1', /reserved/], ['::', /reserved/], ['2001:db8::1', /reserved/],
    ['64:ff9b::7f00:1', /box's own/], ['not-an-address', /not an IP/],
  ] as const) {
    assert.match(homeNetworkBlockedAddress(address, BOX) ?? 'allowed', reason, address);
  }
});

test('without the owner’s choice nothing changes: private addresses are refused as before', () => {
  for (const address of ['192.168.1.20', '10.1.2.3', '100.64.0.1', 'fd12::1']) {
    assert.ok(refusedAddress(address), address);
    assert.ok(publicAddress.checkedAddress('h.example', [address]).hasOwnProperty('refused'), address);
  }
  assert.equal(refusedAddress('93.184.216.34'), null);
});

test('a name with one allowed and one refused answer is refused, whichever comes first', async () => {
  const resolver = (addresses: string[]) => async () => addresses;
  const pinned = await resolveAllowedHost('forge.home.example', HOME, resolver(['192.168.1.20', '93.184.216.34']));
  assert.equal(pinned.address, '192.168.1.20');
  assert.deepEqual(pinned.policy, HOME, 'the connected peer is checked by the same policy');
  for (const mixed of [['192.168.1.20', '10.0.3.5'], ['10.0.3.5', '192.168.1.20'], ['192.168.1.20', '127.0.0.1'], ['192.168.1.20', '169.254.169.254']]) {
    await assert.rejects(resolveAllowedHost('forge.home.example', HOME, resolver(mixed)), /home network or a public one: .*resolves to/, mixed.join());
  }
  // The public policy never carries a policy on the pinned address (its peer check is the public one).
  assert.deepEqual(await urlApp.resolvePublicHost('apps.example.com', resolver(['93.184.216.34'])), { address: '93.184.216.34', family: 4 });
});

test('names: a home network’s own names pass with the choice; the box’s own names and unusable literals never do', () => {
  for (const host of ['forge.lan', 'nas.local', 'git.home.arpa', 'box.internal', 'mirror.test', '192.168.1.20', '[fd12::1]', 'forge.example.org']) {
    assert.equal(isBoxInternalHostname(host), false, host);
    assert.equal(validateAppUrl(`https://${host}/a/youeye-app.yaml`, { homeNetwork: true }), null, host);
  }
  for (const host of ['localhost', 'app.localhost', 'notes.incus', '127.0.0.1', '[::1]', '169.254.169.254', '0x7f.1', '2130706433', '[fe80::1]']) {
    assert.match(validateAppUrl(`https://${host}/a/youeye-app.yaml`, { homeNetwork: true }) ?? '', /this box itself/, host);
  }
  // HTTPS and no credentials, as always.
  assert.match(validateAppUrl('http://192.168.1.20/a.yaml', { homeNetwork: true }) ?? '', /Only HTTPS/);
  assert.match(validateAppUrl('https://u:p@192.168.1.20/a.yaml', { homeNetwork: true }) ?? '', /credentials/);
  // Without the choice: refused, with a hint that says how.
  assert.match(validateAppUrl('https://192.168.1.20/a.yaml') ?? '', /public server.*home network, say so/);
  // A home forge's repository address stands for its manifest only with the choice.
  assert.equal(resolveAppManifestUrl('https://192.168.1.20/owner/nod', { homeNetwork: true }), 'https://192.168.1.20/owner/nod/raw/branch/main/youeye-app.yaml');
  assert.equal(resolveAppManifestUrl('https://192.168.1.20/owner/nod'), 'https://192.168.1.20/owner/nod');
  assert.equal(resolveAppManifestUrl('https://localhost/owner/nod', { homeNetwork: true }), 'https://localhost/owner/nod');
});

// ─── Apps by URL ────────────────────────────────────────────

function appHost(answers: Array<string[]> | string[], box: () => Promise<BoxNetworks> = async () => BOX) {
  const gets: Array<{ url: string; pinned: ResolvedHost }> = [];
  const resolves: string[] = [];
  let boxReads = 0;
  const files: Record<string, string> = {
    '/nod/youeye-app.yaml': appYAML({ id: 'nod', name: 'Nod', version: '1.2.0' }),
  };
  const get: PinnedGet = async (url, pinned) => {
    gets.push({ url: url.toString(), pinned });
    const body = files[url.pathname];
    return body === undefined ? { status: 404, contentType: 'text/plain', body: '' } : { status: 200, contentType: 'text/yaml', body };
  };
  const sequence = Array.isArray(answers[0]) ? answers as string[][] : [answers as string[]];
  const deps: UrlFetchDeps = {
    resolve: async (host) => { resolves.push(host); return sequence[Math.min(resolves.length - 1, sequence.length - 1)]; },
    get,
    boxNetworks: async () => { boxReads++; return box(); },
  };
  return { deps, gets, resolves, get boxReads() { return boxReads; } };
}

const NOD = 'https://forge.lan/nod/youeye-app.yaml';

test('an app on the home network is read with the choice, from the checked address; the box’s networks are read once per app', async () => {
  const host = appHost(['192.168.1.20']);
  const manifest = await fetchUrlApp(NOD, host.deps, { homeNetwork: true });
  assert.equal(manifest.metadata.id, 'nod');
  assert.ok(host.gets.length >= 1);
  assert.ok(host.gets.every((call) => call.pinned.address === '192.168.1.20' && call.pinned.policy?.kind === 'home-network'));
  assert.equal(host.boxReads, 1);

  // Without the choice it is refused before anything is resolved or read of the box.
  const plain = appHost(['192.168.1.20']);
  await assert.rejects(fetchUrlApp('https://192.168.1.20/nod/youeye-app.yaml', plain.deps), /public server/);
  await assert.rejects(fetchUrlApp(NOD, plain.deps), /public server/);
  assert.equal(plain.gets.length, 0);
  assert.equal(plain.boxReads, 0);
});

test('an app on one of the box’s own networks is refused even with the choice, and so is a name that changes to one', async () => {
  for (const address of ['10.0.3.5', '10.210.0.9', '192.168.1.10', '127.0.0.1']) {
    const host = appHost([address]);
    await assert.rejects(fetchUrlApp(NOD, host.deps, { homeNetwork: true }), /resolves to/, address);
    assert.equal(host.gets.length, 0, `nothing is fetched from ${address}`);
  }
  // Rebinding between files: the manifest's answer was a home server, the next file's (its setup files are looked
  // for next to it) is the core containers' bridge.
  const rebinding = appHost([['192.168.1.20'], ['10.0.3.5']]);
  await assert.rejects(fetchUrlApp(NOD, rebinding.deps, { homeNetwork: true }), /resolves to 10\.0\.3\.5, one of this box's own addresses/);
  assert.ok(rebinding.resolves.length >= 2);
  assert.ok(rebinding.gets.length >= 1 && rebinding.gets.every((call) => call.pinned.address === '192.168.1.20'), 'nothing is fetched from the rebound address');
});

test('a box whose own networks cannot be read refuses home-network addresses instead of guessing', async () => {
  const host = appHost(['192.168.1.20'], async () => { throw new Error("This box's own networks could not be read (Incus did not answer)"); });
  await assert.rejects(fetchUrlApp(NOD, host.deps, { homeNetwork: true }), /own networks could not be read/);
  assert.equal(host.gets.length, 0);
});

// ─── Markets ────────────────────────────────────────────────

const HOME_MARKET = 'https://market.lan/apps/';
const homeMarket = () => buildFixtureMarket({ name: 'Home', publisher: 'Owner', sequence: 1795000000, commit: 'home0001',
  apps: [{ id: 'nod', version: '1.2.0' }] }).files;

test('a market session opens on a home address only with the choice, and never on the box’s own', async () => {
  const world = marketWorld({ [HOME_MARKET]: homeMarket() }, { hosts: { resolve: { 'market.lan': ['192.168.1.30'] } } });
  await assert.rejects(openMarketSession(HOME_MARKET, world.hosts.deps), /must point to a public server|must be on a public server/);
  const session = await openMarketSession(HOME_MARKET, world.hosts.deps, { homeNetwork: true });
  assert.equal(session.address, HOME_MARKET);
  assert.equal((await session.get('market.json', 'pointer')).status, 'ok');
  session.close();
  const own = marketWorld({ [HOME_MARKET]: homeMarket() }, { hosts: { resolve: { 'market.lan': ['10.0.3.20'] } } });
  await assert.rejects(openMarketSession(HOME_MARKET, own.hosts.deps, { homeNetwork: true }), /on your home network or a public server: .*box's own/);
  await assert.rejects(openMarketSession('https://localhost/apps/', own.hosts.deps, { homeNetwork: true }), /this box itself/);
  assert.equal(own.hosts.requests.length, 0);
});

/** The real source module over the test's state directory. */
function sourceModule() {
  return load('src/lib/market/source.ts', {
    './market-format': format, './update-routing': routing, './url-app': urlApp,
    './installed-apps': { getAllInstalledApps: async () => [] },
  });
}

test('the choice is kept on the market’s record; an old record, or any other value, reads as public-only', withMarketState(async (directory) => {
  const sources = sourceModule();
  writeFileSync(path.join(directory, 'market-sources.json'), JSON.stringify({ active_sources: [
    { id: 'official', enabled: true },
    { id: 'old', name: 'Old', url: 'https://markets.example.org/old/', enabled: true, priority: 1, accepted_at: '2026-11-18T10:00:00.000Z' },
    { id: 'odd', name: 'Odd', url: 'https://markets.example.org/odd/', enabled: true, priority: 2, home_network_address: 'yes' },
  ] }));
  const before = await sources.getConfiguredMarketSources() as Array<Record<string, unknown>>;
  assert.equal('home_network_address' in before.find((source) => source.id === 'old')!, false);
  assert.equal('home_network_address' in before.find((source) => source.id === 'odd')!, false);
  assert.deepEqual(sources.marketSourceScope(before.find((source) => source.id === 'old')), {});

  // Refused by name without the choice; added with it.
  await assert.rejects(sources.addMarketSource({ url: HOME_MARKET.replace('market.lan', '192.168.1.30') }), /public server/);
  const added = await sources.addMarketSource({ url: HOME_MARKET, homeNetworkAddress: true });
  assert.equal(added.home_network_address, true);
  await assert.rejects(sources.addMarketSource({ url: 'https://x.incus/', homeNetworkAddress: true }), /this box itself/);
  const stored = JSON.parse(readFileSync(path.join(directory, 'market-sources.json'), 'utf8')).active_sources as Array<Record<string, unknown>>;
  assert.equal(stored.find((entry) => entry.id === added.id)!.home_network_address, true);
  assert.equal('home_network_address' in stored.find((entry) => entry.id === 'old')!, false, 'nothing is written for other markets');
  assert.deepEqual(sources.marketSourceScope(added), { homeNetwork: true });

  // A rename keeps it; a list edit cannot set it, and a changed address drops it (with the acceptance).
  let list = await sources.updateMarketSourceList([{ id: 'official' }, { id: 'old' }, { id: 'odd' }, { id: added.id, name: 'Mine' }]) as Array<Record<string, unknown>>;
  assert.equal(list.find((source) => source.id === added.id)!.home_network_address, true);
  list = await sources.updateMarketSourceList([{ id: 'official' }, { id: 'old', home_network_address: true }, { id: 'odd' }, { id: added.id }]) as Array<Record<string, unknown>>;
  assert.equal('home_network_address' in list.find((source) => source.id === 'old')!, false);
  assert.throws(() => sources.applyMarketSourceListEdit(list, [{ id: added.id, url: 'https://192.168.1.31/apps/' }]), /public server/);
  list = await sources.updateMarketSourceList([{ id: 'official' }, { id: 'old' }, { id: 'odd' }, { id: added.id, url: 'https://markets.example.org/moved/' }]) as Array<Record<string, unknown>>;
  const moved = list.find((source) => source.id === added.id)!;
  assert.equal('home_network_address' in moved, false);
  assert.equal(moved.accepted_at, undefined);
}));

test('a home-network market refreshes from its home address; the same market without the choice does not', withMarketState(async (directory) => {
  const world = marketWorld({ [HOME_MARKET]: homeMarket() }, { hosts: { resolve: { 'market.lan': ['192.168.1.30'] } } });
  const source = { id: 'custom-1', name: 'Home', kind: 'url' as const, url: HOME_MARKET, enabled: true, priority: 1,
    accepted_at: '2026-12-07T00:00:00.000Z', home_network_address: true as const };
  writeFileSync(path.join(directory, 'market-sources.json'), JSON.stringify({ active_sources: [{ id: 'official', enabled: true }, source] }));
  const accepted = await world.store.refreshMarket(source);
  assert.equal(accepted.address, HOME_MARKET);
  assert.ok(world.hosts.requests.length > 0 && world.hosts.requests.every((request) => request.pinned === '192.168.1.30'));

  const publicOnly: Partial<typeof source> & Omit<typeof source, 'home_network_address'> = { ...source };
  delete publicOnly.home_network_address;
  const other = marketWorld({ [HOME_MARKET]: homeMarket() }, { hosts: { resolve: { 'market.lan': ['192.168.1.30'] } } });
  writeFileSync(path.join(directory, 'market-sources.json'), JSON.stringify({ active_sources: [{ id: 'official', enabled: true }, { ...publicOnly, id: 'custom-2' }] }));
  await assert.rejects(other.store.refreshMarket({ ...publicOnly, id: 'custom-2' }), /public server/);
  assert.equal(other.hosts.requests.length, 0);
}));

// ─── The routes ─────────────────────────────────────────────

const json = (body: unknown, init?: ResponseInit) => Response.json(body, init);
const next = { NextResponse: { json } };

function routes(world: ReturnType<typeof marketWorld>, state = { admin: true, csrf: true }) {
  const rbac = load('src/lib/auth/rbac.ts', {
    'next/server': next,
    './session': {
      getSession: async () => ({ username: state.admin ? 'owner' : 'reader', isAdmin: state.admin, authMethod: 'sso' }),
      verifyCSRFToken: async () => state.csrf,
    },
  });
  const sources = world.sources;
  const answer = load('src/app/api/market/add/market-preview-answer.ts', {
    'next/server': next, '@/lib/market/market-store': world.store, '@/lib/market/source': sources,
  });
  const typed = load('src/app/api/market/source/preview/route.ts', {
    'next/server': next, '@/lib/auth/rbac': rbac, '@/lib/market/source': sources, '../../add/market-preview-answer': answer,
  });
  const add = load('src/app/api/market/source/route.ts', {
    'next/server': next, '@/lib/auth/rbac': rbac, '@/lib/market/source': sources, '@/lib/market/market-store': world.store,
    '@/lib/market/catalog': { clearCatalogCache() {} },
  });
  const linkParameter = load('src/app/api/market/add/link-parameter.ts', {
    '@/components/market/sign-in-location': { MAX_SIGN_IN_RETURN_PATH: 2048 },
    '@/lib/market/source': sources, '@/lib/market/url-app': urlApp,
  });
  const link = load('src/app/api/market/add/preview/route.ts', {
    'next/server': next, '@/lib/auth/rbac': rbac, '@/lib/market/direct-apps': {}, '@/lib/market/url-app': urlApp,
    '@/lib/market/home-network': {}, '@/lib/market/usb-devices': {}, '@/lib/market/app-ports': {},
    '../link-parameter': linkParameter, '../market-preview-answer': answer,
  });
  return { typed, add, link, state };
}

const post = (url: string, body?: unknown) => new Request(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test('the typed preview and the add take the owner’s choice; the link preview never does, whatever the request says', withMarketState(async (directory) => {
  const world = marketWorld({ [HOME_MARKET]: homeMarket() },
    { sources: sourceModule(), hosts: { resolve: { 'market.lan': ['192.168.1.30'], 'own.lan': ['10.0.3.9'] } } });
  const { typed, add, link, state } = routes(world);

  // The link: refused by name and by address, with any extra parameter or body.
  for (const query of [`market=${encodeURIComponent(HOME_MARKET)}&homeNetworkAddress=true`, `market=${encodeURIComponent('https://192.168.1.30/apps/')}&homeNetwork=1`]) {
    const answer = await link.POST(post(`https://cp.example.test/api/market/add/preview?${query}`, { homeNetworkAddress: true }));
    assert.ok(answer.status === 400 || answer.status === 502, query);
    assert.match((await answer.json()).error, /public server/, query);
  }

  // Typed, without the choice: refused like a link.
  const plain = await typed.POST(post('https://cp.example.test/api/market/source/preview', { url: HOME_MARKET }));
  assert.equal(plain.status, 502);
  assert.match((await plain.json()).error, /public server/);
  // Typed, with it: the market's own words.
  const home = await typed.POST(post('https://cp.example.test/api/market/source/preview', { url: HOME_MARKET, homeNetworkAddress: true }));
  assert.equal(home.status, 200);
  const preview = await home.json();
  assert.equal(preview.name, 'Home');
  assert.equal(preview.home_network_address, true);
  // One of the box's own networks, even with it.
  const own = await typed.POST(post('https://cp.example.test/api/market/source/preview', { url: 'https://own.lan/apps/', homeNetworkAddress: true }));
  assert.equal(own.status, 502);
  assert.match((await own.json()).error, /box's own/);
  // A flag that is not a boolean, and callers who may not add.
  assert.equal((await typed.POST(post('https://cp.example.test/api/market/source/preview', { url: HOME_MARKET, homeNetworkAddress: 'yes' }))).status, 400);
  state.csrf = false;
  assert.equal((await typed.POST(post('https://cp.example.test/api/market/source/preview', { url: HOME_MARKET, homeNetworkAddress: true }))).status, 403);
  assert.equal((await add.POST(post('https://cp.example.test/api/market/source', { url: HOME_MARKET, acceptRisk: true, homeNetworkAddress: true }))).status, 403);
  state.csrf = true;
  state.admin = false;
  assert.equal((await typed.POST(post('https://cp.example.test/api/market/source/preview', { url: HOME_MARKET, homeNetworkAddress: true }))).status, 403);
  assert.equal((await add.POST(post('https://cp.example.test/api/market/source', { url: HOME_MARKET, acceptRisk: true, homeNetworkAddress: true }))).status, 403);
  state.admin = true;

  // Adding: without the choice nothing is added; with it, the source remembers it and its first copy is read.
  const refused = await add.POST(post('https://cp.example.test/api/market/source', { url: HOME_MARKET, acceptRisk: true }));
  assert.equal(refused.status, 400);
  const added = await add.POST(post('https://cp.example.test/api/market/source', { url: HOME_MARKET, acceptRisk: true, homeNetworkAddress: true }));
  assert.equal(added.status, 200);
  const body = await added.json();
  assert.equal(body.source.home_network_address, true);
  assert.equal(body.source.market?.name, 'Home');
  const stored = JSON.parse(readFileSync(path.join(directory, 'market-sources.json'), 'utf8')).active_sources as Array<Record<string, unknown>>;
  assert.equal(stored.find((entry) => entry.url === HOME_MARKET)!.home_network_address, true);
}));

// ─── Added apps ─────────────────────────────────────────────

function directApps(fetchUrlAppSpy: (url: string, deps: unknown, scope: unknown) => Promise<unknown>) {
  const directory = mkdtempSync(path.join(tmpdir(), 'youeye-direct-'));
  const jsonStore = load('src/lib/storage/json-store.ts', {});
  const loaded = load('src/lib/market/direct-apps.ts', {
    '@/lib/storage/json-store': { ...jsonStore, statePath: (name: string) => path.join(directory, name) },
    './catalog': { manifestToMarketApp: () => ({}) },
    './app-format/compile': compile,
    './url-app': { ...urlApp, fetchUrlApp: fetchUrlAppSpy },
  });
  return { module: loaded, directory, file: path.join(directory, 'direct-market-apps.json') };
}

test('an Added app remembers the choice for its updates; an entry without it is read from public servers only', async () => {
  const host = appHost(['192.168.1.20']);
  const scopes: unknown[] = [];
  const spy = async (url: string, _deps: unknown, scope: unknown) => { scopes.push(scope); return fetchUrlApp(url, host.deps, scope as never); };
  const { module, directory, file } = directApps(spy);
  try {
    const manifest = await fetchUrlApp(NOD, host.deps, { homeNetwork: true });
    const saved = await module.saveDirectMarketApp({ manifestUrl: NOD, manifest, homeNetworkAddress: true });
    assert.equal(saved.homeNetworkAddress, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries[saved.sourceId].homeNetworkAddress, true);
    // An update reads with the same choice; saving the update without naming it keeps it.
    const update = await module.fetchDirectMarketAppUpdate(saved.sourceId);
    assert.equal(update.manifest.metadata.id, 'nod');
    assert.deepEqual(scopes.at(-1), { homeNetwork: true });
    await module.saveDirectMarketApp({ manifestUrl: NOD, manifest });
    assert.equal((await module.getDirectMarketApp(saved.sourceId)).homeNetworkAddress, true);
    // The Market listing says where it comes from.
    assert.equal(module.directMarketAppToMarketApp(await module.getDirectMarketApp(saved.sourceId)).sourceOnHomeNetwork, true);

    // An entry from before (no field), or with another value: public only, and its update is refused for a home address.
    const store = JSON.parse(readFileSync(file, 'utf8'));
    delete store.entries[saved.sourceId].homeNetworkAddress;
    writeFileSync(file, JSON.stringify(store));
    assert.equal('homeNetworkAddress' in await module.getDirectMarketApp(saved.sourceId), false);
    await assert.rejects(module.fetchDirectMarketAppUpdate(saved.sourceId), /no longer validates: URL must point to a public server/);
    assert.deepEqual(scopes.at(-1), {});
    store.entries[saved.sourceId].homeNetworkAddress = 'true';
    writeFileSync(file, JSON.stringify(store));
    assert.equal('homeNetworkAddress' in await module.getDirectMarketApp(saved.sourceId), false);
    // Re-adding it without the choice records that it was read as public.
    await module.saveDirectMarketApp({ manifestUrl: NOD, manifest, homeNetworkAddress: false });
    assert.equal('homeNetworkAddress' in JSON.parse(readFileSync(file, 'utf8')).entries[saved.sourceId], false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the URL routes take the choice only as a boolean, and validate-url only with the CSRF token', async () => {
  const validate = readFileSync(path.join(root, 'src/app/api/market/validate-url/route.ts'), 'utf8');
  assert.match(validate, /scope\.homeNetwork && !await verifyCSRFToken/);
  assert.match(validate, /saveDirectMarketApp\(\{ manifestUrl: resolvedUrl, manifest, homeNetworkAddress: scope\.homeNetwork \}\)/);
  const install = readFileSync(path.join(root, 'src/app/api/market/install-url/route.ts'), 'utf8');
  assert.match(install, /requireAdmin\(\)[\s\S]*verifyCSRFToken/);
  assert.match(install, /saveDirectMarketApp\(\{ manifestUrl, manifest: fetched, homeNetworkAddress: scope\.homeNetwork \}\)/);
  for (const text of [validate, install]) {
    assert.match(text, /typeof body\.homeNetworkAddress !== 'boolean'/);
    assert.match(text, /fetchUrlApp\([^)]*, undefined, scope\)/);
  }
  // The updater keeps the choice when it records an updated Added app.
  assert.match(readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8'), /homeNetworkAddress: directUpdate\.entry\.homeNetworkAddress === true/);
  // The link page never sends it.
  assert.doesNotMatch(readFileSync(path.join(root, 'src/app/market/add/page.tsx'), 'utf8'), /homeNetwork/);
});

test('the screens offer the choice with one plain line, and label a home-network source', () => {
  const sourcesPage = readFileSync(path.join(root, 'src/app/market/sources/page.tsx'), 'utf8');
  assert.match(sourcesPage, /'\/api\/market\/source\/preview'/);
  assert.doesNotMatch(sourcesPage, /\/api\/market\/add\/preview/, 'a typed address is not previewed as a link');
  assert.match(sourcesPage, /homeNetwork\.label[\s\S]*homeNetwork\.marketHint/);
  assert.match(sourcesPage, /s\.home_network_address && <Badge[^>]*>\{marketStore\("homeNetwork\.badge"\)\}/);
  const dialog = readFileSync(path.join(root, 'src/components/market/install-from-url-dialog.tsx'), 'utf8');
  assert.match(dialog, /homeNetwork\.label[\s\S]*homeNetwork\.appHint/);
  assert.equal((dialog.match(/homeNetwork \? \{ homeNetworkAddress: true \} : \{\}/g) ?? []).length, 2, 'both the add and the install send it');
  assert.match(readFileSync(path.join(root, 'src/app/market/[appId]/page.tsx'), 'utf8'), /app\.sourceOnHomeNetwork \?/);
  for (const language of ['en', 'de', 'es', 'fr', 'ru']) {
    const messages = JSON.parse(readFileSync(path.join(root, 'messages', `${language}.json`), 'utf8')).marketStore.homeNetwork;
    for (const key of ['label', 'marketHint', 'appHint', 'badge', 'appNote']) assert.ok(messages?.[key], `${language} ${key}`);
  }
});

// ─── The box's own networks, from Incus ─────────────────────

test('the box’s own networks: every managed network’s subnets, the host’s other addresses, HOST_IP; unreadable is a refusal', async () => {
  const previous = process.env.HOST_IP;
  process.env.HOST_IP = '192.168.1.10';
  try {
    const answers: Record<string, unknown> = {
      '/1.0/networks': ['/1.0/networks/incusbr0', '/1.0/networks/yeapp3', '/1.0/networks/eth0', '/1.0/networks/lo', '/1.0/networks/vethgone'],
      '/1.0/networks/incusbr0': { managed: true, config: { 'ipv4.address': '10.0.3.1/24', 'ipv6.address': 'fd42:0:0:3::1/64' } },
      '/1.0/networks/yeapp3': { managed: true, config: { 'ipv4.address': '10.210.3.1/24', 'ipv6.address': 'none' } },
      '/1.0/networks/eth0': { managed: false },
      '/1.0/networks/eth0/state': { addresses: [{ address: '192.168.1.11', netmask: '24' }, { address: 'fe80::1%eth0', netmask: '64' }] },
      '/1.0/networks/lo': { managed: false },
      '/1.0/networks/lo/state': { addresses: [{ address: '127.0.0.1' }] },
    };
    const request = async (_method: string, url: string) => {
      if (!(url in answers)) throw new Error('not found');
      return { type: 'sync', metadata: answers[url] };
    };
    const box = await readBoxNetworks(request as never);
    assert.deepEqual([...box.subnets].sort(), ['10.0.3.1/24', '10.210.3.1/24', 'fd42:0:0:3::1/64']);
    for (const address of ['192.168.1.10', '192.168.1.11', 'fe80::1', '127.0.0.1', '::1']) assert.ok(box.addresses.includes(address), address);
    assert.equal(box.addresses.includes('192.168.1.0'), false, 'the home network itself stays allowed');
    assert.equal(homeNetworkBlockedAddress('192.168.1.20', box), null);
    assert.ok(homeNetworkBlockedAddress('192.168.1.11', box));
    assert.ok(homeNetworkBlockedAddress('10.210.3.40', box));

    await assert.rejects(readBoxNetworks((async () => { throw new Error('connect ENOENT'); }) as never), /could not be read/);
    await assert.rejects(readBoxNetworks((async (_m: string, url: string) => (url === '/1.0/networks'
      ? { type: 'sync', metadata: ['/1.0/networks/incusbr0'] } : Promise.reject(new Error('timeout')))) as never), /incusbr0: timeout/);
  } finally {
    if (previous === undefined) delete process.env.HOST_IP; else process.env.HOST_IP = previous;
  }
});

test('backups and restores carry the choice: the market files are copied whole', () => {
  const state = readFileSync(path.join(root, 'src/lib/backup/market-state.ts'), 'utf8');
  assert.match(state, /'market-sources\.json': 'market-sources\.json'/);
  assert.match(state, /'direct-market-apps\.json': path\.join\('state', 'direct-market-apps\.json'\)/);
  // The restore check refuses only what is not JSON, or an Added-app store of another shape: extra fields pass.
  assert.doesNotMatch(state, /home_network|homeNetwork/);
});
