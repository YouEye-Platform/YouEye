/**
 * The install dialog offers the connections an install can make with the apps already on the box, both ways, and the
 * install makes the ticked ones once the app is installed, each as Settings' Approve makes it. A connection that fails
 * stays a suggestion with its reason and never fails the install; one line says what was made and what is left.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { InstallConnections, defaultConnectChoices, tickedConnections } from '../src/components/market/install-connections';
import { readInstallConnections } from '../src/lib/market/install-connection-pairs';
import type { InstallConnectionOffer, Suggestion } from '../src/lib/bridges/suggestions';
import type { AppManifest, InstallMetadata, ProvidesSpec, WantSpec } from '../src/lib/market/types';
import { load, root } from './fixtures/market-world';

const source = (file: string) => readFileSync(path.join(root, file), 'utf8');

// ─── A box: installed apps with their frozen manifests, connections and stored suggestions ───

type Box = { apps: Record<string, { name: string; wants?: Partial<WantSpec>[]; provides?: Partial<ProvidesSpec>[] }>; bridges?: Array<{ from: string; to: string }>; stored?: Partial<Suggestion>[]; written?: Suggestion[]; notices?: Array<{ title: string; message: string }> };

const want = (w: Partial<WantSpec>): WantSpec => ({ name: w.appId ?? w.type ?? 'x', scope: 'service', ...w }) as WantSpec;
const provide = (type: string): ProvidesSpec => ({ type, scope: 'service' });

function manifestOf(id: string, app: Box['apps'][string]): AppManifest {
  return { metadata: { id, name: app.name }, wants: (app.wants ?? []).map(want), provides: (app.provides ?? []) as ProvidesSpec[], containers: [] } as unknown as AppManifest;
}

function suggestionsModule(box: Box) {
  return load('src/lib/bridges/suggestions.ts', {
    'fs/promises': {
      readFile: async () => JSON.stringify(box.written ?? box.stored ?? []),
      mkdir: async () => undefined,
    },
    '../market/metadata': {
      listReadableInstalledApps: async () => Object.keys(box.apps).map((appId) => ({ appId }) as InstallMetadata),
    },
    '../market/frozen-manifest': {
      readInstalledAppManifest: async (id: string) => {
        if (!box.apps[id]) throw new Error('not installed');
        return manifestOf(id, box.apps[id]);
      },
    },
    '../health/notification-bridge': { sendNotificationToUI: async (notice: { title: string; message: string }) => { (box.notices ??= []).push(notice); } },
    './store': { loadBridges: async () => (box.bridges ?? []).map((b) => ({ id: `${b.from}-to-${b.to}`, ...b })) },
    './atomic-json-store': { writeJsonAtomically: async (_file: string, value: Suggestion[]) => { box.written = value; } },
  });
}

const prowlarr = manifestOf('prowlarr', {
  name: 'Prowlarr',
  provides: [provide('indexer')],
  wants: [
    { appId: 'byparr', name: 'Byparr', description: 'Get indexers past Cloudflare checks' },
    { appId: 'qbittorrent', name: 'qBittorrent', description: "Send releases grabbed in Prowlarr's search to qBittorrent" },
    { appId: 'sabnzbd', name: 'SABnzbd' },
  ],
});
const arrBox = (): Box => ({
  apps: {
    sonarr: { name: 'Sonarr', provides: [provide('pvr')], wants: [
      { appId: 'prowlarr', name: 'Prowlarr', description: 'Manage indexers for Sonarr in Prowlarr' }, { appId: 'qbittorrent', name: 'qBittorrent' }] },
    radarr: { name: 'Radarr', provides: [provide('pvr')], wants: [
      { appId: 'prowlarr', name: 'Prowlarr', description: 'Manage indexers for Radarr in Prowlarr' }, { appId: 'qbittorrent', name: 'qBittorrent' }] },
    qbittorrent: { name: 'qBittorrent', provides: [provide('download-client')] },
  },
  bridges: [{ from: 'sonarr', to: 'qbittorrent' }, { from: 'radarr', to: 'qbittorrent' }],
});
const pairs = (offers: InstallConnectionOffer[]) => offers.map((o) => `${o.from}>${o.to}`);

test('installing Prowlarr next to Sonarr, Radarr and qBittorrent offers the three connections, both ways', async () => {
  const offers: InstallConnectionOffer[] = await suggestionsModule(arrBox()).connectionsToOfferAtInstall(prowlarr);
  assert.deepEqual(pairs(offers), ['prowlarr>qbittorrent', 'sonarr>prowlarr', 'radarr>prowlarr']);
  assert.deepEqual(offers[0], { from: 'prowlarr', to: 'qbittorrent', fromName: 'Prowlarr', toName: 'qBittorrent',
    description: "Send releases grabbed in Prowlarr's search to qBittorrent" });
  assert.deepEqual(offers[1], { from: 'sonarr', to: 'prowlarr', fromName: 'Sonarr', toName: 'Prowlarr',
    description: 'Manage indexers for Sonarr in Prowlarr' });
  // Byparr and SABnzbd are not installed: nothing to connect now (they stay suggestions for later).
});

test('a second download client of the same type is not offered; a connected pair or a link is not either', async () => {
  const box: Box = {
    apps: {
      // Sonarr takes any download client (one), and is connected to qBittorrent.
      sonarr: { name: 'Sonarr', wants: [{ type: 'download-client', name: 'Download client' }, { appId: 'prowlarr', name: 'Prowlarr' }] },
      // Lidarr takes any, and none yet: it is offered the new one.
      lidarr: { name: 'Lidarr', wants: [{ type: 'download-client', name: 'Download client' }] },
      // Readarr takes every download client (`many`).
      readarr: { name: 'Readarr', wants: [{ type: 'download-client', name: 'Download client', many: true }] },
      // A link needs no approval: never offered.
      home: { name: 'Home', wants: [{ appId: 'transmission', name: 'Transmission', link: true }] },
      qbittorrent: { name: 'qBittorrent', provides: [provide('download-client')] },
      already: { name: 'Already', wants: [{ appId: 'transmission', name: 'Transmission' }] },
    },
    bridges: [{ from: 'sonarr', to: 'qbittorrent' }, { from: 'readarr', to: 'qbittorrent' }, { from: 'already', to: 'transmission' }],
  };
  const transmission = manifestOf('transmission', { name: 'Transmission', provides: [provide('download-client')] });
  assert.deepEqual(pairs(await suggestionsModule(box).connectionsToOfferAtInstall(transmission)), ['lidarr>transmission', 'readarr>transmission']);
});

test('this app takes one provider of a type it wants once, and an app it names outright wins over a type entry', async () => {
  const box: Box = { apps: {
    searxng: { name: 'SearXNG', provides: [provide('search-engine')] },
    whoogle: { name: 'Whoogle', provides: [provide('search-engine')] },
    'engine-a': { name: 'Engine A', provides: [provide('ai')] },
    'engine-b': { name: 'Engine B', provides: [provide('ai')] },
  } };
  const search = manifestOf('search', { name: 'Search', wants: [
    { type: 'search-engine', name: 'Search engine' }, { appId: 'whoogle', name: 'Whoogle' }, { type: 'ai', name: 'AI' }] });
  // Whoogle is named: it is the search engine. SearXNG would be a second one. One AI engine, the first installed.
  assert.deepEqual(pairs(await suggestionsModule(box).connectionsToOfferAtInstall(search)), ['search>whoogle', 'search>engine-a']);
  // Nothing installed: nothing offered.
  assert.deepEqual(await suggestionsModule({ apps: {} }).connectionsToOfferAtInstall(search), []);
});

test('a pair whose suggestion the owner dismissed before is offered, marked so (the dialog leaves it off)', async () => {
  const box = arrBox();
  box.stored = [{ id: 'bridge-radarr-prowlarr', type: 'bridge', fromAppId: 'radarr', targetAppId: 'prowlarr', dismissed: true, targetInstalled: false }];
  const offers: InstallConnectionOffer[] = await suggestionsModule(box).connectionsToOfferAtInstall(prowlarr);
  assert.equal(offers.find((o) => o.from === 'radarr')?.dismissed, true);
  assert.equal(offers.find((o) => o.from === 'sonarr')?.dismissed, undefined);
  assert.deepEqual(defaultConnectChoices(offers), { 'prowlarr>qbittorrent': true, 'sonarr>prowlarr': true, 'radarr>prowlarr': false });
});

// ─── Connections an app marks `off_at_install` ───

const homeAssistant = (): Box['apps'][string] => ({ name: 'Home Assistant', wants: [
  { appId: 'mosquitto', name: 'Mosquitto', description: 'Talk to your devices' },
  { appId: 'sonarr', name: 'Sonarr', description: 'Show upcoming episodes in the calendar', offAtInstall: true },
] });
const sonarr = { name: 'Sonarr', provides: [provide('pvr')] };
const mosquitto = { name: 'Mosquitto', provides: [provide('mqtt')] };

test('a connection its app marks as off is offered switched off, whichever of the two is installed last', async () => {
  // Home Assistant last.
  const last: InstallConnectionOffer[] = await suggestionsModule({ apps: { sonarr, mosquitto } })
    .connectionsToOfferAtInstall(manifestOf('homeassistant', homeAssistant()));
  assert.deepEqual(last, [
    { from: 'homeassistant', to: 'sonarr', fromName: 'Home Assistant', toName: 'Sonarr', description: 'Show upcoming episodes in the calendar', offAtInstall: true },
    { from: 'homeassistant', to: 'mosquitto', fromName: 'Home Assistant', toName: 'Mosquitto', description: 'Talk to your devices' },
  ]);
  assert.deepEqual(defaultConnectChoices(last), { 'homeassistant>sonarr': false, 'homeassistant>mosquitto': true });
  // Untouched, only Mosquitto goes with the install (also before the dialog has set its choices); a ticked Sonarr does too.
  for (const untouched of [defaultConnectChoices(last), {}]) assert.deepEqual(tickedConnections(last, untouched), [{ from: 'homeassistant', to: 'mosquitto' }]);
  assert.deepEqual(tickedConnections(last, { ...defaultConnectChoices(last), 'homeassistant>sonarr': true }),
    [{ from: 'homeassistant', to: 'sonarr' }, { from: 'homeassistant', to: 'mosquitto' }]);
  // Home Assistant first: the mark is read from its installed copy.
  for (const [id, app, off] of [['sonarr', sonarr, true], ['mosquitto', mosquitto, false]] as const) {
    const first: InstallConnectionOffer[] = await suggestionsModule({ apps: { homeassistant: homeAssistant() } }).connectionsToOfferAtInstall(manifestOf(id, app));
    assert.deepEqual(pairs(first), [`homeassistant>${id}`]);
    assert.equal(first[0].offAtInstall, off || undefined, id);
    assert.deepEqual(tickedConnections(first, defaultConnectChoices(first)), off ? [] : [{ from: 'homeassistant', to: id }]);
  }
});

test('a marked type entry with many is off for each provider; the entry that names the app decides for it', async () => {
  const apps = { sonarr, radarr: { name: 'Radarr', provides: [provide('pvr')] } };
  const byType: Partial<WantSpec> = { type: 'pvr', name: 'Video managers', many: true, offAtInstall: true };
  const offered = async (wants: Partial<WantSpec>[]): Promise<Array<[string, true | undefined]>> =>
    (await suggestionsModule({ apps }).connectionsToOfferAtInstall(manifestOf('homeassistant', { name: 'Home Assistant', wants })))
      .map((o: InstallConnectionOffer) => [o.to, o.offAtInstall]);
  assert.deepEqual(await offered([byType]), [['sonarr', true], ['radarr', true]]);
  assert.deepEqual(await offered([byType, { appId: 'sonarr', name: 'Sonarr' }]), [['sonarr', undefined], ['radarr', true]]);
});

test('a notice about new connections only when the install dialog did not show them; an update still sends one', async () => {
  const fresh = (): Box => ({ apps: { homeassistant: homeAssistant(), sonarr } });
  const installed = (box: Box, install?: { shown: boolean }) =>
    suggestionsModule(box).generateSuggestionsForApp(manifestOf('sonarr', sonarr), undefined, install);
  const waiting = (box: Box) => box.written?.map((s) => [s.id, s.targetInstalled, s.dismissed]);
  // The dialog showed it and it was left off (`connections: []`): stored for Settings, no notice.
  const shown = fresh();
  await installed(shown, { shown: true });
  assert.deepEqual(waiting(shown), [['bridge-homeassistant-sonarr', true, false]]);
  assert.equal(shown.notices, undefined);
  // The CLI or a bundle: one notice.
  const quiet = fresh();
  await installed(quiet, { shown: false });
  assert.deepEqual(waiting(quiet), waiting(shown));
  assert.deepEqual(quiet.notices?.map((n) => n.title), ['New app connection available']);
  // An update whose new release brings the connection: one notice.
  const updated: Box = { apps: { homeassistant: { name: 'Home Assistant' }, sonarr }, stored: [] };
  await suggestionsModule(updated).refreshSuggestionsForUpdatedApp(manifestOf('homeassistant', homeAssistant()));
  assert.deepEqual(updated.notices?.map((n) => n.title), ['New app connection available']);
});

test('the offers agree with what Approve allows once the app is installed (suggestionForPair)', async () => {
  // Same box with Prowlarr installed: every offered pair is one Approve takes.
  const box = arrBox();
  const offers: InstallConnectionOffer[] = await suggestionsModule(box).connectionsToOfferAtInstall(prowlarr);
  box.apps.prowlarr = { name: 'Prowlarr', provides: [provide('indexer')], wants: (prowlarr.wants ?? []) };
  const installed = suggestionsModule(box);
  for (const offer of offers) assert.ok(await installed.suggestionForPair(offer.from, offer.to), `${offer.from} → ${offer.to}`);
});

// ─── The install request ───

test('the request names pairs of app ids with the app being installed on one side; anything else is refused', () => {
  assert.equal(readInstallConnections(undefined, 'prowlarr'), undefined);
  assert.deepEqual(readInstallConnections([], 'prowlarr'), []);
  assert.deepEqual(readInstallConnections([{ from: 'sonarr', to: 'prowlarr' }, { from: 'sonarr', to: 'prowlarr' }, { from: 'prowlarr', to: 'qbittorrent' }], 'prowlarr'),
    [{ from: 'sonarr', to: 'prowlarr' }, { from: 'prowlarr', to: 'qbittorrent' }]);
  for (const bad of [
    'sonarr', {}, [{ from: 'sonarr', to: 'radarr' }], [{ from: 'prowlarr', to: 'prowlarr' }], [{ from: '../x', to: 'prowlarr' }],
    [{ from: 'sonarr' }], [null], Array.from({ length: 65 }, (_, i) => ({ from: `a${i}`, to: 'prowlarr' })),
  ]) {
    assert.throws(() => readInstallConnections(bad, 'prowlarr'), /Invalid connections/, JSON.stringify(bad).slice(0, 60));
  }
  // The install route's request is read by the queue's request reader (install-jobs.ts readInstallRequest).
  const route = source('src/lib/market/install-jobs.ts');
  assert.match(route, /config\.connections = readInstallConnections\(config\.connections, config\.appId\);/);
  assert.match(route, /delete config\.bundleWiring;/, 'a bundle member\'s wiring is never taken from a request');
});

test('whose an install\'s connections are is the signed-in YouEye ID person, never a name in the request', () => {
  const jobs = load('src/lib/market/install-jobs.ts', {});
  assert.equal(jobs.connectionsPersonOf({ username: 'anna', authMethod: 'sso', identityId: 'anna-id' }), 'anna-id');
  for (const session of [{ username: 'root', authMethod: 'pam' }, { username: 'cli', authMethod: 'cli', identityId: 'x' },
    { username: 'owner', authMethod: 'setup', identityId: 'x' }, { username: 'old', authMethod: 'sso' }]) {
    assert.equal(jobs.connectionsPersonOf(session), undefined, session.authMethod);
  }
  const route = source('src/lib/market/install-jobs.ts');
  assert.match(route, /delete config\.connectionsPerson;\n\s*const person = connectionsPersonOf\(session\);\n\s*if \(person\) config\.connectionsPerson = person;/);
  assert.match(source('src/app/api/market/bundles/[id]/install/route.ts'), /const person = connectionsPersonOf\(auth\.session\);/);
});

// ─── The install makes them ───

function installConnections(options: {
  approve: (pair: string) => { state: string; reason?: string; waitingFor?: string } | Error;
  declared?: (pair: string) => boolean;
  suggestions?: Partial<Suggestion>[];
  noteFails?: boolean;
}) {
  const world = { approved: [] as string[], noted: [] as Array<[string, string]>, events: [] as Array<{ status: string; message: string }> };
  const mod = load('src/lib/market/install-connections.ts', {
    '../bridges/approve': {
      approveConnection: async (s: Suggestion) => {
        const pair = `${s.fromAppId}>${s.targetAppId}`;
        world.approved.push(pair);
        const answer = options.approve(pair);
        if (answer instanceof Error) throw answer;
        return { bridgeId: `${s.fromAppId}-to-${s.targetAppId}`, ...answer };
      },
    },
    '../bridges/suggestions': {
      suggestionForPair: async (from: string, to: string) => (options.declared ?? (() => true))(`${from}>${to}`)
        ? { id: `bridge-${from}-${to}`, type: 'bridge', fromAppId: from, targetAppId: to } : null,
      noteSuggestionFailure: async (s: Suggestion, code: string) => {
        if (options.noteFails) throw new Error('disk full');
        world.noted.push([`${s.fromAppId}>${s.targetAppId}`, code]);
      },
      listSuggestions: async () => options.suggestions ?? [],
    },
    '../http/lifecycle-busy': { isLifecycleBusy: (error: unknown) => error instanceof Error && error.message === 'busy' },
    './frozen-manifest': {
      readInstalledAppManifest: async (id: string) => ({ metadata: { name: ({ sonarr: 'Sonarr', radarr: 'Radarr', qbittorrent: 'qBittorrent', lidarr: 'Lidarr' } as Record<string, string>)[id] ?? id } }),
    },
    './install-tracker': { logOperationFailure: () => 'rid' },
  });
  const emit = (status: string, message: string) => { world.events.push({ status, message }); };
  return { mod, world, emit };
}

test('the ticked pairs are made after the install; a failing one leaves the app installed and its suggestion with the reason', async () => {
  const { mod, world, emit } = installConnections({
    approve: (pair) => pair === 'radarr>prowlarr' ? new Error('incus said no') : { state: 'connected' },
    suggestions: [
      { id: 'bridge-radarr-prowlarr', type: 'bridge', fromAppId: 'radarr', targetAppId: 'prowlarr', targetInstalled: true, dismissed: false },
      { id: 'bridge-prowlarr-byparr', type: 'bridge', fromAppId: 'prowlarr', targetAppId: 'byparr', targetAppName: 'Byparr', targetInstalled: false, dismissed: false },
      { id: 'bridge-prowlarr-sabnzbd', type: 'bridge', fromAppId: 'prowlarr', targetAppId: 'sabnzbd', targetAppName: 'SABnzbd', targetInstalled: false, dismissed: false },
    ],
  });
  const results = await mod.finishInstallConnections('prowlarr', 'Prowlarr',
    [{ from: 'prowlarr', to: 'qbittorrent' }, { from: 'sonarr', to: 'prowlarr' }, { from: 'radarr', to: 'prowlarr' }], emit);
  assert.deepEqual(world.approved, ['prowlarr>qbittorrent', 'sonarr>prowlarr', 'radarr>prowlarr']);
  assert.deepEqual(results.map((r: { state: string }) => r.state), ['connected', 'connected', 'failed']);
  assert.deepEqual(world.noted, [['radarr>prowlarr', 'error']]);
  // Never an error event: the progress would show the install as failed.
  assert.ok(world.events.every((e) => e.status !== 'error'), JSON.stringify(world.events));
  assert.deepEqual(world.events.map((e) => e.message), [
    'Connecting Prowlarr → qBittorrent…', 'Connected Prowlarr → qBittorrent',
    'Connecting Sonarr → Prowlarr…', 'Connected Sonarr → Prowlarr',
    'Connecting Radarr → Prowlarr…',
    'Not connected: Radarr → Prowlarr: the connection could not be set up; the cause is in the Control Panel log. It waits in Settings → Apps → Connections.',
    'Connected 2 apps; 1 connection not made (waiting in Settings → Apps → Connections); 2 more when Byparr and SABnzbd are installed',
  ]);
  assert.equal(world.events.at(-1)?.status, 'warning');
});

test('a connect file that fails: connected, its setup failed, said so, and the install goes on', async () => {
  const { mod, world, emit } = installConnections({
    approve: (pair) => pair === 'sonarr>prowlarr'
      ? { state: 'setup-failed', reason: 'POST /api/v1/applications returned HTTP 400' } : { state: 'connected' },
  });
  const results = await mod.finishInstallConnections('prowlarr', 'Prowlarr',
    [{ from: 'sonarr', to: 'prowlarr' }, { from: 'radarr', to: 'prowlarr' }], emit);
  assert.deepEqual(results.map((r: { state: string }) => r.state), ['setup-failed', 'connected']);
  assert.ok(world.events.some((e) => e.status === 'warning'
    && e.message === 'Connected Sonarr → Prowlarr, but its setup failed: POST /api/v1/applications returned HTTP 400. Try again in Settings → Apps → Connections.'));
  assert.equal(world.events.at(-1)?.message, 'Connected 1 app; 1 connection made but not set up (try again in Settings → Apps → Connections)');
  assert.deepEqual(world.noted, [], 'a connection made with a failed setup is in Settings with its reason, not a suggestion');
});

test('a connect file that needs the person\'s key: connected, and the install says whose key it needs and why', async () => {
  const { mod, world, emit } = installConnections({
    approve: () => ({ state: 'setup-failed', reason: 'Radarr cannot make keys: add one you made in the app. Add your Radarr key in Settings → Keys and access', needsKey: 'radarr' }),
  });
  const results = await mod.finishInstallConnections('prowlarr', 'Prowlarr', [{ from: 'prowlarr', to: 'radarr' }], emit, { person: 'anna-id' });
  assert.deepEqual(results, [{ from: 'prowlarr', to: 'radarr', state: 'setup-failed',
    reason: 'Radarr cannot make keys: add one you made in the app. Add your Radarr key in Settings → Keys and access', needsKey: 'radarr' }]);
  assert.ok(world.events.some((e) => e.status === 'warning'
    && e.message === 'Connected Prowlarr → Radarr, but it needs a key for Radarr: Radarr cannot make keys: add one you made in the app. Add your Radarr key in Settings → Keys and access'),
  JSON.stringify(world.events));
});

test('a pair the installed apps no longer declare is not made; a busy app says so; a stopped app sets it up at its start', async () => {
  const { mod, world, emit } = installConnections({
    declared: (pair) => pair !== 'lidarr>prowlarr',
    approve: (pair) => pair === 'radarr>prowlarr' ? new Error('busy') : { state: 'waiting-start', waitingFor: 'sonarr' },
  });
  const results = await mod.finishInstallConnections('prowlarr', 'Prowlarr',
    [{ from: 'lidarr', to: 'prowlarr' }, { from: 'radarr', to: 'prowlarr' }, { from: 'sonarr', to: 'prowlarr' }], emit);
  assert.deepEqual(world.approved, ['radarr>prowlarr', 'sonarr>prowlarr']);
  assert.deepEqual(results.map((r: { state: string }) => r.state), ['failed', 'failed', 'waiting-start']);
  assert.deepEqual(world.noted, [['radarr>prowlarr', 'busy']]);
  const messages = world.events.map((e) => e.message);
  assert.ok(messages.includes('Not connected: Lidarr → Prowlarr. Lidarr does not connect to Prowlarr any more.'));
  assert.ok(messages.includes('Connected Sonarr → Prowlarr; it is set up when Sonarr starts'));
  assert.equal(messages.at(-1), 'Connected 1 app; 2 connections not made (waiting in Settings → Apps → Connections)');
});

test('a failure that could not be kept does not say it waits in Settings', async () => {
  const { mod, world, emit } = installConnections({ approve: () => new Error('incus said no'), noteFails: true });
  const results = await mod.finishInstallConnections('prowlarr', 'Prowlarr', [{ from: 'sonarr', to: 'prowlarr' }], emit);
  assert.deepEqual(results.map((r: { state: string }) => r.state), ['failed']);
  assert.ok(world.events.some((e) => e.status === 'warning'
    && e.message === 'Not connected: Sonarr → Prowlarr: the connection could not be set up; the cause is in the Control Panel log.'));
});

test('a connection not made is kept for Settings: shown again if it was dismissed, stored if it was missing', async () => {
  const pair = { id: 'bridge-radarr-prowlarr', type: 'bridge', fromAppId: 'radarr', targetAppId: 'prowlarr', dismissed: false } as Suggestion;
  const dismissed: Box = { apps: {}, stored: [{ ...pair, dismissed: true }] };
  await suggestionsModule(dismissed).noteSuggestionFailure(pair, 'busy');
  assert.equal(dismissed.written?.length, 1);
  assert.equal(dismissed.written?.[0].dismissed, false);
  assert.equal(dismissed.written?.[0].failure?.code, 'busy');
  const missing: Box = { apps: {}, stored: [] };
  await suggestionsModule(missing).noteSuggestionFailure(pair, 'error');
  assert.deepEqual(missing.written?.map((s) => [s.id, s.dismissed, s.failure?.code]), [['bridge-radarr-prowlarr', false, 'error']]);
});

test('why an install did not make a connection is shown only while it applies: gone at uninstall, at a later install and at dismiss', async () => {
  // Sonarr is installed; Prowlarr's install had "Sonarr uses Prowlarr" ticked, and its approval found Sonarr busy.
  const box: Box = { apps: { sonarr: arrBox().apps.sonarr, prowlarr: { name: 'Prowlarr', provides: [provide('indexer')] } } };
  const store = () => suggestionsModule(box);
  const pair = () => box.written?.find((s) => s.id === 'bridge-sonarr-prowlarr');
  await store().generateSuggestionsForApp(manifestOf('prowlarr', box.apps.prowlarr), undefined, { shown: true });
  await store().noteSuggestionFailure(pair()!, 'busy');
  assert.equal(pair()?.failure?.code, 'busy');
  // An update of either app or Settings' regenerate keeps it: the connection still was not made.
  await store().refreshSuggestionsForUpdatedApp(manifestOf('sonarr', box.apps.sonarr));
  await store().refreshSuggestionsForUpdatedApp(manifestOf('prowlarr', box.apps.prowlarr!));
  await store().generateSuggestionsForApp(manifestOf('sonarr', box.apps.sonarr));
  assert.equal(pair()?.failure?.code, 'busy');
  // An approval that connected the pair but could not remove its suggestion left the note beside the connection:
  // a later install of either app drops it too.
  box.bridges = [{ from: 'sonarr', to: 'prowlarr' }];
  await store().generateSuggestionsForApp(manifestOf('sonarr', box.apps.sonarr), undefined, { shown: true });
  assert.equal(pair()?.failure, undefined);
  box.bridges = [];
  await store().noteSuggestionFailure(pair()!, 'busy');
  // Prowlarr is uninstalled: the pair waits for it again, and the failure of that install goes with it.
  delete box.apps.prowlarr;
  await store().forgetSuggestionsForApp('prowlarr');
  assert.equal(pair()?.targetInstalled, false);
  assert.equal(pair()?.failure, undefined);
  // The same with a failure noted on the waiting pair (an older store): the uninstall clears it too.
  await store().noteSuggestionFailure(pair()!, 'error');
  await store().forgetSuggestionsForApp('prowlarr');
  assert.equal(pair()?.failure, undefined);
  // Prowlarr installed again, this time with the switch off: no failure is left from the first install.
  await store().noteSuggestionFailure(pair()!, 'busy');
  box.apps.prowlarr = { name: 'Prowlarr', provides: [provide('indexer')] };
  await store().generateSuggestionsForApp(manifestOf('prowlarr', box.apps.prowlarr), undefined, { shown: true });
  assert.equal(pair()?.targetInstalled, true);
  assert.equal(pair()?.failure, undefined);
  // Dismissed: the owner decided, the failure goes.
  await store().noteSuggestionFailure(pair()!, 'busy');
  await store().dismissSuggestion('bridge-sonarr-prowlarr');
  assert.equal(pair()?.dismissed, true);
  assert.equal(pair()?.failure, undefined);
  // Settings shows a failure only beside a pair whose target is installed.
  assert.match(source('src/components/settings-shell/app-connections.tsx'), /const installed = s\.targetInstalled !== false;[\s\S]*\{s\.failure && installed && \(/);
});

test('the line counts what matters: nothing ticked leaves them to approve, but not what a bundle wires or installs; nothing to say, no line', async () => {
  const suggestions: Partial<Suggestion>[] = [
    { id: 'a', type: 'bridge', fromAppId: 'sonarr', targetAppId: 'prowlarr', targetInstalled: true, dismissed: false },
    { id: 'b', type: 'bridge', fromAppId: 'radarr', targetAppId: 'prowlarr', targetInstalled: true, dismissed: false },
    { id: 'c', type: 'bridge', fromAppId: 'lidarr', targetAppId: 'prowlarr', targetInstalled: true, dismissed: true },
    { id: 'd', type: 'bridge', fromAppId: 'prowlarr', targetAppId: 'byparr', targetAppName: 'Byparr', targetInstalled: false, dismissed: false },
    { id: 'e', type: 'bridge', fromAppId: 'sonarr', targetAppId: 'radarr', targetInstalled: true, dismissed: false },
  ];
  const { mod } = installConnections({ approve: () => ({ state: 'connected' }) });
  assert.deepEqual(mod.installConnectionsLine('prowlarr', [], suggestions),
    { status: 'success', message: '2 connections to approve in Settings → Apps → Connections; 1 more when Byparr is installed' });
  // A bundle with Sonarr, Prowlarr and Byparr that wires Sonarr → Prowlarr: Radarr → Prowlarr still waits for approval.
  assert.deepEqual(mod.installConnectionsLine('prowlarr', [], suggestions,
    { bundle: { members: ['sonarr', 'prowlarr', 'byparr'], connections: [{ from: 'sonarr', to: 'prowlarr' }] } }),
    { status: 'success', message: '1 connection to approve in Settings → Apps → Connections' });
  assert.equal(mod.installConnectionsLine('prowlarr', [], []), undefined);
  assert.equal(mod.installConnectionsLine('memos', [], suggestions), undefined);
});

test('the engine: suggestions quietly at step 12, the ticked connections after the install, outside its locks and the platform hold, never for a restore', () => {
  const engine = source('src/lib/market/engine.ts');
  assert.doesNotMatch(engine, /Generated \$\{suggestions\.length\} connection suggestions/);
  assert.match(engine, /await generateSuggestionsForApp\(manifest, undefined, \{ shown: config\.connections !== undefined \}\);/);
  const install = engine.slice(engine.indexOf('export async function installApp('), engine.indexOf('export async function connectInstalledApp('));
  assert.ok(install.length > 1000);
  assert.doesNotMatch(install, /finishInstallConnections/, 'installApp itself makes none: its caller does, after the hold');
  const connect = engine.slice(engine.indexOf('export async function connectInstalledApp('));
  assert.match(connect, /withUserOperationLockWait\(\(\) => finishInstallConnections\(/);
  assert.match(connect, /\{ bundle: config\.bundleWiring, \.\.\.\(config\.connectionsPerson \? \{ person: config\.connectionsPerson \} : \{\}\) \}/);
  // A catalog install and a URL install both run as the queue's install job (install-jobs.ts runInstallJob), whose
  // platform hold the runner lets go of on the job's word (app-queue.ts releaseHold).
  assert.match(source('src/lib/market/app-queue.ts'), /releaseHold: \(ifInterrupted\) => \{[^}]*persistQuietly\(job\);\s*\}\s*hold\.release\(\);/);
  for (const file of ['src/lib/market/install-jobs.ts']) {
    const route = source(file);
    const installed = route.indexOf('() => installApp(manifest, config, onEvent, abortController.signal)');
    const released = route.search(/context\.releaseHold\?\.\(\{ state: 'done', message: installedBeforeRestartMessage\(appName\) \}\);\n\s*await new Promise\(\(resolve\) => setImmediate\(resolve\)\);[^\n]*\n\s*await connectInstalledApp\(manifest, config, onEvent, at\);/);
    const finished = route.indexOf('finishTracking(config.appId);', released);
    assert.ok(installed > 0 && released > installed && finished > released, `${file}: install, let go of the hold, connect, then done`);
  }
  const bundle = source('src/lib/market/bundle-installer.ts');
  assert.match(bundle, /bundleWiring: \{ members: bundle\.members, connections: bundle\.connections\.map/);
  assert.match(bundle, /await installApp\(manifest, config, memberEvent, signal\);\n[^\n]*\n\s*await connectInstalledApp\(manifest, config, memberEvent, \{ step, totalSteps \}\);/);
  // A backup restore brings the app's connections back itself.
  assert.doesNotMatch(source('src/lib/backup/app-restore.ts'), /connectInstalledApp/);
  // The approval is Settings' own.
  assert.match(source('src/app/api/suggestions/route.ts'), /approveConnection\(approved, !!connected, person \? \{ person \} : \{\}\)/);
});

// ─── The connections endpoint: only for an administrator ───

function connectionsRoute(admin: boolean, sources: string[] = [], household: (source: string | null) => unknown = () => null,
  kept: () => Promise<unknown> = async () => { throw new Error('not asked for'); }) {
  return load('src/app/api/market/app/[appId]/connections/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/lib/market/catalog': {
      fetchManifest: async () => { sources.push('official'); return prowlarr; },
      fetchManifestFromSource: async (_id: string, source: string) => { sources.push(source); return prowlarr; },
      fetchAvailableApps: async () => [],
    },
    '@/lib/market/household-folders': { previewHouseholdFolders: async (_manifest: unknown, source: string | null) => household(source) },
    '@/lib/market/source': { OFFICIAL_MARKET_SOURCE_ID: 'official' },
    '@/lib/market/frozen-manifest': { installedOrCatalogManifest: async (_id: string, fetch: () => Promise<AppManifest>) => fetch() },
    '@/lib/market/install-source': { readKeptRecord: async () => ({ appId: 'prowlarr' }), keptInstallVersion: kept },
    '@/lib/market/installed-apps': { getAllInstalledApps: async () => [] },
    '@/lib/auth/session': { getSession: async () => ({ isAdmin: admin }) },
    '@/lib/bridges/suggestions': {
      connectionsToOfferAtInstall: async () => [{ from: 'sonarr', to: 'prowlarr', fromName: 'Sonarr', toName: 'Prowlarr' }],
    },
  });
}

test('the connections endpoint lists what can be connected now for an administrator, and nothing of it for anyone else', async () => {
  const params = { params: Promise.resolve({ appId: 'prowlarr' }) };
  const admin = await connectionsRoute(true).GET({}, params);
  assert.deepEqual(admin.body.connectNow, [{ from: 'sonarr', to: 'prowlarr', fromName: 'Sonarr', toName: 'Prowlarr' }]);
  const other = await connectionsRoute(false).GET({}, params);
  assert.equal(other.status, 200);
  assert.equal('connectNow' in other.body, false);
  assert.ok(other.body.internet, 'the rest of the answer is unchanged');
  assert.equal('householdFolders' in other.body, false, 'an app without household folders says nothing of them');
  // Its household folders, asked of the market it comes from; one that can't be read leaves the rest of the answer.
  const view = { view: { folders: [], whole: [] }, problems: ['No app may change all of Personal'], refusals: [{ code: 'private-whole', space: { en: 'Personal' } }] };
  const asked: Array<string | null> = [];
  const refused = await connectionsRoute(true, [], (source) => { asked.push(source); return view; }).GET({}, params);
  assert.deepEqual([refused.body.householdFolders, asked], [view, ['official']]);
  const unread = await connectionsRoute(true, [], () => { throw new Error('no record'); }).GET({}, params);
  assert.deepEqual([unread.status, 'householdFolders' in unread.body], [200, false]);
});

test('the connections endpoint reads the app from the Market the dialog installs from', async () => {
  const params = { params: Promise.resolve({ appId: 'prowlarr' }) };
  const ask = (query: string) => ({ nextUrl: new URL(`https://box.example.test/api/market/app/prowlarr/connections${query}`) });
  const sources: string[] = [];
  const route = connectionsRoute(true, sources);
  for (const query of ['?source=friends', '', '?source=direct%3Aabc', '?source=file%3Aabc']) await route.GET(ask(query), params);
  assert.deepEqual(sources, ['friends', 'official', 'official', 'official']);
  const dialog = source('src/components/market/install-dialog.tsx');
  assert.match(dialog, /fetch\(`\/api\/market\/app\/\$\{encodeURIComponent\(app\.id\)\}\/connections\$\{source\}`\)/);
});

test('the connections endpoint answers for the version the kept data comes back in, for an administrator only', async () => {
  const params = { params: Promise.resolve({ appId: 'prowlarr' }) };
  const ask = { nextUrl: new URL('https://box.example.test/api/market/app/prowlarr/connections?source=friends&kept=1') };
  const old = { ...prowlarr, internet: { proxy: [{ host: 'then.example.test', paths: ['/'] }] } } as AppManifest;
  const comesBack = async () => ({ manifest: old, source: { sourceId: 'official' } });
  const folders: Array<string | null> = [];
  const admin = await connectionsRoute(true, [], (source) => { folders.push(source); return null; }, comesBack).GET(ask, params);
  assert.deepEqual(admin.body.internet.proxy.map((scope: { host: string }) => scope.host), ['then.example.test']);
  assert.deepEqual(folders, ['official'], 'the dictionary of the source the app had');
  const sources: string[] = [];
  const other = await connectionsRoute(false, sources, () => null, comesBack).GET(ask, params);
  assert.deepEqual([other.status, sources], [200, ['friends']], 'nobody else learns of kept data');
  // Data that can't come back now: the Market's version, as without it.
  const refused: string[] = [];
  assert.equal((await connectionsRoute(true, refused, () => null, async () => { throw new Error('gone'); }).GET(ask, params)).status, 200);
  assert.deepEqual(refused, ['friends']);
});

// ─── The dialog's "Connect to" ───

const LOCALES = ['en', 'ru', 'es', 'de', 'fr'];
const messages = (locale: string) => JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8'));
const offers: InstallConnectionOffer[] = [
  { from: 'prowlarr', to: 'qbittorrent', fromName: 'Prowlarr', toName: 'qBittorrent', description: "Send releases grabbed in Prowlarr's search to qBittorrent" },
  { from: 'sonarr', to: 'prowlarr', fromName: 'Sonarr', toName: 'Prowlarr' },
  { from: 'radarr', to: 'prowlarr', fromName: 'Radarr', toName: 'Prowlarr', dismissed: true },
];

function render(locale: string, shown: InstallConnectionOffer[] | undefined, appName = 'Prowlarr') {
  function Dialog() {
    const [choices, setChoices] = useState(() => defaultConnectChoices(shown));
    return createElement(InstallConnections, { offers: shown, choices, onChange: setChoices, appId: 'prowlarr', appName });
  }
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages: messages(locale), timeZone: 'UTC' }, createElement(Dialog)))
    .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

test('"Connect to" shows one switch per connection, on unless turned down before; the ticked ones go with the install', () => {
  const html = render('en', offers, 'Indexers');
  assert.match(html, /<h3 id="install-connect"[^>]*>Connect to<\/h3>/);
  assert.ok(html.includes('The ones switched on are connected as part of the install. The others wait for you in Settings → Apps → Connections.'));
  assert.ok(html.includes('Indexers uses qBittorrent'));
  assert.ok(html.includes("Send releases grabbed in Prowlarr's search to qBittorrent"));
  assert.ok(html.includes('Sonarr uses Indexers'));
  assert.ok(html.includes('Sonarr is set up to work with Indexers.'), 'words of its own when the app gives none');
  assert.ok(html.includes('<span class="block">You turned this one down before. Left off, it stays turned down.</span>'), 'on a line of its own: a description has no full stop');
  const switches = [...html.matchAll(/role="switch"[^>]*aria-checked="(true|false)"|aria-checked="(true|false)"[^>]*role="switch"/g)].map((m) => m[1] ?? m[2]);
  assert.deepEqual(switches, ['true', 'true', 'false']);
  assert.deepEqual(tickedConnections(offers, defaultConnectChoices(offers)), [{ from: 'prowlarr', to: 'qbittorrent' }, { from: 'sonarr', to: 'prowlarr' }]);
  assert.deepEqual(tickedConnections(offers, { 'sonarr>prowlarr': false, 'radarr>prowlarr': true }),
    [{ from: 'prowlarr', to: 'qbittorrent' }, { from: 'radarr', to: 'prowlarr' }]);
});

test('a connection its app marks as off starts switched off and says why, in every language, with the names of the dialog', () => {
  const marked: InstallConnectionOffer[] = [
    { from: 'homeassistant', to: 'prowlarr', fromName: 'Home Assistant', toName: 'Prowlarr', description: 'Show your indexers', offAtInstall: true },
    { from: 'other', to: 'prowlarr', fromName: 'Other', toName: 'Prowlarr', offAtInstall: true, dismissed: true },
    { from: 'plain', to: 'prowlarr', fromName: 'Plain', toName: 'Prowlarr' },
  ];
  const html = render('en', marked, 'Indexers');
  assert.ok(html.includes('Show your indexers<span class="block">Everyone who uses Home Assistant will see what comes from Indexers, so it starts switched off.</span>'), html);
  assert.ok(html.includes('so it starts switched off.</span><span class="block">You turned this one down before. Left off, it stays turned down.</span>'), 'both reasons');
  assert.deepEqual([...html.matchAll(/aria-checked="(true|false)"/g)].map((m) => m[1]), ['false', 'false', 'true']);
  assert.equal(html.split('starts switched off').length - 1, 2, 'nothing of it on an unmarked one');
  for (const locale of LOCALES) {
    const sentence = messages(locale).marketStore.install.connectOffAtInstall;
    assert.ok(render(locale, marked).includes(sentence.replace('{from}', 'Home Assistant').replace('{to}', 'Prowlarr')), locale);
    if (locale !== 'en') assert.notEqual(sentence, messages('en').marketStore.install.connectOffAtInstall, locale);
  }
});

test('nothing to connect, or not an administrator (no connectNow): no section, and nothing goes with the install', () => {
  assert.equal(render('en', undefined), '');
  assert.equal(render('en', []), '');
  assert.equal(tickedConnections(undefined, {}), undefined);
  const dialog = source('src/components/market/install-dialog.tsx');
  assert.match(dialog, /\.\.\.\(connections\?\.connectNow\?\.length \? \{ connections: tickedConnections\(connections\.connectNow, connectChoices\) \} : \{\}\)/);
  // After "who can use it".
  assert.ok(dialog.indexOf('<InstallConnections') > dialog.indexOf('id="install-access"'));
  assert.ok(dialog.indexOf('<InstallConnections') < dialog.indexOf('id="install-ports"'));
});

test('every language says it, and Settings says why a connection ticked at install was not made', () => {
  for (const locale of LOCALES) {
    const html = render(locale, offers);
    const store = messages(locale).marketStore.install;
    for (const key of ['connectTitle', 'connectDismissed']) assert.ok(html.includes(store[key]), `${locale} ${key}`);
    assert.ok(html.includes(store.connectHint), `${locale} connectHint`);
    if (locale !== 'en') {
      const en = messages('en');
      for (const key of ['connectTitle', 'connectHint', 'connectNoDescription', 'connectDismissed']) {
        assert.notEqual(store[key], en.marketStore.install[key], `${locale} translates ${key}`);
      }
      for (const key of ['connectionFailedAtInstallBusy', 'connectionFailedAtInstallError']) {
        assert.notEqual(messages(locale).interface[key], en.interface[key], `${locale} translates ${key}`);
      }
    }
    // Settings says why in the owner's language: the suggestion keeps a code, never English words.
    for (const key of ['connectionFailedAtInstallBusy', 'connectionFailedAtInstallError']) {
      assert.ok(messages(locale).interface[key] && !messages(locale).interface[key].includes('{'), `${locale} ${key}`);
    }
  }
  assert.match(source('src/components/settings-shell/app-connections.tsx'),
    /\{s\.failure && installed && \([\s\S]*translateInterface\(s\.failure\.code === "busy" \? "connectionFailedAtInstallBusy" : "connectionFailedAtInstallError"\)/);
});
