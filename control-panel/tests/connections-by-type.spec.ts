/**
 * Connections by type (`connects: - type: <t>, setup: …`): the type's file runs once per provider, as
 * `connect-type:<t>`, with that provider's `${peer.*}`; `many: true` takes every installed provider, one approval each.
 * Connections by app, and a type entry without `many`, behave as before.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { runConnectionWiring, type WiringDeps } from '../src/lib/market/wire-runner';
import { networkConnectEntry } from '../src/lib/market/connect-peer';
import type { SetupTransport } from '../src/lib/market/setup-runner';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';
import { load } from './fixtures/market-world';

const PROVIDERS = ['sonarr', 'radarr', 'lidarr'];

/** A download client that registers every video manager (`many`), and names Sonarr by app as well (`app`). */
function consumer(options: { many?: boolean; byApp?: boolean } = {}): AppManifest {
  const connects: Record<string, unknown>[] = [];
  if (options.byApp) connects.push({ app: 'sonarr', name: 'Sonarr', setup: 'setup/connect-sonarr.yaml' });
  connects.push({ type: 'pvr', name: 'Video managers', scope: 'service', setup: 'setup/connect-pvr.yaml', ...(options.many ? { many: true } : {}) });
  const setups: Record<string, unknown> = {
    'setup/connect-pvr.yaml': {
      schema: 'youeye.setup.v1', for: 'connect-type:pvr',
      steps: [{ http: { method: 'POST', path: '/api/clients', target: 'peer', body: { id: '${peer.id}', name: '${peer.name}', open: '${peer.public_url}', url: '${peer.url}' } } }],
      remove: [{ http: { method: 'DELETE', path: '/api/clients/${peer.id}', target: 'peer' } }],
    },
  };
  if (options.byApp) {
    setups['setup/connect-sonarr.yaml'] = {
      schema: 'youeye.setup.v1', for: 'connect:sonarr', steps: [{ http: { method: 'POST', path: '/api/sonarr-only', target: 'peer' } }],
    };
  }
  return appFixture({ id: 'sabnzbd', connects }, setups);
}

const provider = (id: string) => appFixture({ id, name: id[0].toUpperCase() + id.slice(1), port: 8989, provides: [{ type: 'pvr' }] });

function world(manifest: AppManifest) {
  const manifests: Record<string, AppManifest> = { sabnzbd: manifest, ...Object.fromEntries(PROVIDERS.map((id) => [id, provider(id)])) };
  const addresses: Record<string, string> = { 'app-sabnzbd': '10.10.0.2', 'app-sonarr': '10.20.0.2', 'app-radarr': '10.21.0.2', 'app-lidarr': '10.22.0.2' };
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const transport: SetupTransport = {
    async address(container, _network, iface) { return iface ? '10.30.0.9' : addresses[container]; },
    async fetch(url, request) {
      calls.push(`${request.method} ${url}`);
      if (request.body) bodies.push(JSON.parse(request.body));
      return { status: 200, body: '{}' };
    },
    async exec() { return { exitCode: 0, stdout: '', stderr: '' }; },
    async writeFile() {},
    async restart() {},
    async sleep() {},
  };
  const metadata = (appId: string): InstallMetadata => ({
    appId, subdomain: appId, domain: 'box.example', enableSSO: false, installedAt: 'now', integration: 'basic',
    containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }],
  });
  const deps: WiringDeps = {
    readManifest: async (appId) => { if (!manifests[appId]) throw new Error('not installed'); return manifests[appId]; },
    readMetadata: async (appId) => (manifests[appId] ? metadata(appId) : null),
    isApproved: async () => true,
    readSecret: async () => null,
    transport,
  };
  return { deps, calls, bodies };
}

test('a type entry\'s file runs once per provider, with that provider\'s values; removing one runs its remove: only', async () => {
  const { deps, calls, bodies } = world(consumer({ many: true }));
  for (const id of PROVIDERS) assert.deepEqual(await runConnectionWiring('sabnzbd', id, deps), { ran: true });
  assert.deepEqual(calls, [
    'POST http://10.20.0.2:8989/api/clients', 'POST http://10.21.0.2:8989/api/clients', 'POST http://10.22.0.2:8989/api/clients',
  ]);
  assert.deepEqual(bodies, PROVIDERS.map((id, index) => ({
    id, name: id[0].toUpperCase() + id.slice(1), open: `https://${id}.box.example`, url: `http://10.2${index}.0.2:8989`,
  })));
  calls.length = 0;
  assert.deepEqual(await runConnectionWiring('sabnzbd', 'radarr', deps, { remove: true }), { ran: true });
  assert.deepEqual(calls, ['DELETE http://10.21.0.2:8989/api/clients/radarr']);
});

test('an app: entry naming the peer runs its own file; the type file runs for the other providers', async () => {
  const { deps, calls } = world(consumer({ many: true, byApp: true }));
  assert.deepEqual(await runConnectionWiring('sabnzbd', 'sonarr', deps), { ran: true });
  assert.deepEqual(await runConnectionWiring('sabnzbd', 'radarr', deps), { ran: true });
  assert.deepEqual(calls, ['POST http://10.20.0.2:8989/api/sonarr-only', 'POST http://10.21.0.2:8989/api/clients']);
  // An app that provides nothing the consumer wants runs nothing.
  assert.deepEqual(await runConnectionWiring('sabnzbd', 'other', { ...deps, readManifest: async (id) => (id === 'other' ? appFixture({ id: 'other' }) : deps.readManifest(id)) }), { ran: false });
});

test('which entry runs: by app first (with a file), then the first network type entry the peer provides', () => {
  const wants = [
    { type: 'page', name: 'Pages', scope: 'user' as const, link: true as const, setup: 'setup/connect-page.yaml' },
    { appId: 'sonarr', name: 'Sonarr', scope: 'user' as const },
    { type: 'indexer', name: 'Indexers', scope: 'user' as const, setup: 'setup/connect-indexer.yaml' },
    { type: 'pvr', name: 'Video managers', scope: 'user' as const, setup: 'setup/connect-pvr.yaml' },
  ];
  const provides = [{ type: 'page', scope: 'user' as const }, { type: 'pvr', scope: 'user' as const }];
  // The app: entry has no file: the type entry's runs. The link entry is never a network connection's.
  assert.deepEqual(networkConnectEntry(wants, 'sonarr', provides)?.purpose, 'connect-type:pvr');
  assert.deepEqual(networkConnectEntry(wants, 'prowlarr', [{ type: 'indexer', scope: 'user' }, ...provides])?.purpose, 'connect-type:indexer');
  assert.equal(networkConnectEntry(wants, 'zigbee2mqtt', [{ type: 'page', scope: 'user' }]), null);
  assert.deepEqual(networkConnectEntry([{ ...wants[1], setup: 'setup/connect-sonarr.yaml' }, wants[3]], 'sonarr', provides)?.purpose, 'connect:sonarr');
});

// ─── Suggestions and switching ────────────────────────────

function suggestionsModule(options: { many: boolean; connected: string[] }) {
  const manifest = consumer({ many: options.many });
  const manifests: Record<string, AppManifest> = { sabnzbd: manifest, ...Object.fromEntries(PROVIDERS.map((id) => [id, provider(id)])) };
  let stored = '[]';
  const notified: string[] = [];
  const mod = load('src/lib/bridges/suggestions.ts', {
    'fs/promises': { readFile: async () => stored, mkdir: async () => {} },
    '../market/metadata': { listReadableInstalledApps: async () => Object.keys(manifests).map((appId) => ({ appId })) },
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => manifests[appId] },
    '../health/notification-bridge': { sendNotificationToUI: async (n: { message: string }) => { notified.push(n.message); } },
    './store': { loadBridges: async () => options.connected.map((to) => ({ id: `sabnzbd-to-${to}`, from: 'sabnzbd', to })) },
    './atomic-json-store': { writeJsonAtomically: async (_file: string, value: unknown) => { stored = JSON.stringify(value); } },
  });
  return { mod, manifest, notified, stored: () => JSON.parse(stored) as Array<{ fromAppId: string; targetAppId: string }> };
}

test('many: every provider is suggested and approvable, the second and third too', async () => {
  const fresh = suggestionsModule({ many: true, connected: [] });
  await fresh.mod.generateSuggestionsForApp(fresh.manifest);
  assert.deepEqual(fresh.stored().map((s) => s.targetAppId), PROVIDERS);
  assert.equal(fresh.notified.length, 1);
  const two = suggestionsModule({ many: true, connected: ['sonarr', 'radarr'] });
  assert.equal((await two.mod.suggestionForPair('sabnzbd', 'lidarr'))?.targetAppId, 'lidarr');
});

test('one provider by type: a second is still refused (Settings switches it with "Use …")', async () => {
  const one = suggestionsModule({ many: false, connected: ['sonarr'] });
  assert.equal(await one.mod.suggestionForPair('sabnzbd', 'radarr'), null);
  assert.equal((await suggestionsModule({ many: false, connected: [] }).mod.suggestionForPair('sabnzbd', 'radarr'))?.targetAppId, 'radarr');
});
