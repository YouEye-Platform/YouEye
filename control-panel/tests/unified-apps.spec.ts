/**
 * GET /api/apps/unified, what Settings → Apps and `youeye app list|info` show: on a box with many apps it is one Incus
 * read for every container's state, and never a container's own `/state`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './fixtures/market-world';

type Meta = { appId: string; containers: { name: string; containerName: string }[]; enabled?: boolean; desiredState?: string };
const definitions = [
  { id: 'incus', displayName: 'Incus', containers: [], category: 'system' },
  { id: 'caddy', displayName: 'Caddy', containers: [{ name: 'youeye-caddy', canControl: true }], category: 'infrastructure', systemImageId: 'caddy' },
  { id: 'pointer', displayName: 'YouEye AI', containers: [{ name: 'youeye-pointer', canControl: true }], category: 'system', lxdConfig: {} },
];
const app = (appId: string, containers: string[], more: Partial<Meta> = {}): Meta =>
  ({ appId, containers: containers.map((name) => ({ name, containerName: name })), ...more });
const instance = (name: string, status = 'Running') => ({ name, status, last_used_at: 'start-1', config: { 'volatile.eth0.hwaddr': `mac-${name}` },
  expanded_devices: { eth0: { type: 'nic', network: `net-${name}` } } });

function world(options: { apps: Meta[]; instances: ReturnType<typeof instance>[]; incusDown?: boolean }) {
  const requests: string[] = [];
  const manifests: string[] = [];
  let plans = 0;
  const answer = (metadata: unknown) => ({ type: 'sync', metadata });
  const incusRequest = async (_method: string, path: string) => {
    requests.push(path);
    if (options.incusDown) throw new Error('Socket error: Socket timeout');
    if (path === '/1.0/instances?recursion=1') return answer(options.instances);
    const one = /^\/1\.0\/instances\/([^/?]+)$/.exec(path);
    if (one) {
      const found = options.instances.find((item) => item.name === one[1]);
      return found ? answer(found) : { type: 'error', error_code: 404 };
    }
    throw new Error(`unexpected request ${path}`);
  };
  const manifest = async (appId: string) => {
    manifests.push(appId);
    return { metadata: { name: `The ${appId}` }, containers: [], surfaces: [] };
  };
  const route = load('src/app/api/apps/unified/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) } },
    '@/lib/auth': { getSession: async () => ({ username: 'owner' }) },
    '@/lib/incus/server': { incusRequest },
    '@/lib/incus/container-ip': { runningInstanceAddress: async (record: { name: string }) => {
      requests.push(`lease ${record.name}`);
      return { address: `10.0.0.${record.name.length}`, kept: false };
    } },
    '@/lib/market/app-icons-sync': { iconsOfInstalled: async () => new Map(), darkIconAddress: () => undefined },
    '@/lib/spine/client': { spineClient: { status: async () => ({ incus: { version: '7.0' } }) } },
    '@/lib/releases/installed-release': { installedRelease: async () => null, RELEASE_NUMBERED_PARTS: new Set(), releasePartVersion: () => undefined },
    '@/lib/apps/definitions': { APP_DEFINITIONS: definitions },
    '@/lib/version': { displayRelease: (value: string) => value },
    '@/lib/apps/update-cache': { getLastCheckedAt: () => null, isCheckInProgress: () => false },
    '@/lib/apps/lxd-updates': { checkLxdAppUpdate: async () => ({ hasUpdate: false }) },
    '@/lib/market/metadata': { listReadableInstalledApps: async () => options.apps },
    '@/lib/market/installed-apps': { getAllInstalledApps: async () => [], latestHealthCheckedAt: () => null },
    '@/lib/market/catalog': { fetchManifest: manifest },
    '@/lib/market/frozen-manifest': { readInstalledAppManifest: manifest },
    '@/lib/infrastructure/system-updater': { planSystemUpdates: async () => { plans++; return []; } },
    '@/lib/apps/unfinished-removal': { removalUnfinished: async () => false },
    '@/lib/market/household-folders': { readHouseholdRecord: async () => ({}), emptyHouseholdRecord: () => ({}),
      installedFolderView: () => ({ folders: [], whole: [] }) },
  });
  const get = async (query = '') => {
    requests.length = 0; manifests.length = 0; plans = 0;
    const response = await route.GET(new Request(`http://localhost/api/apps/unified${query}`));
    assert.equal(response.status, 200);
    return (await response.json()).apps as Array<{ id: string; status: string; containers: { name: string; status: string; ip?: string }[] }>;
  };
  return { get, requests, manifests, plans: () => plans };
}

const stopped = Array.from({ length: 100 }, (_, i) => app(`off-${i}`, [`app-off-${i}`], { enabled: false, desiredState: 'stopped' }));
const apps = [
  app('memos', ['app-memos']), app('immich', ['app-immich', 'app-immich-db']), app('halted', ['app-halted']), app('gone', ['app-gone']), ...stopped,
];
const instances = [
  instance('youeye-caddy'), instance('youeye-pointer', 'Stopped'), instance('app-memos'), instance('app-immich'),
  instance('app-immich-db', 'Stopped'), instance('app-halted', 'Stopped'), ...stopped.map((meta) => instance(meta.containers[0].containerName, 'Stopped')),
];

test('100 stopped apps: one Incus read, an address only for what runs, and the right states', async () => {
  const w = world({ apps, instances });
  const list = await w.get();
  assert.deepEqual([...w.requests].sort(), ['/1.0/instances?recursion=1', 'lease app-immich', 'lease app-memos', 'lease youeye-caddy']);
  const of = (id: string) => list.find((entry) => entry.id === id)!;
  assert.equal(list.length, definitions.length + apps.length);
  assert.equal(of('incus').status, 'running');
  assert.equal(of('caddy').status, 'running');
  assert.equal(of('pointer').status, 'stopped');
  assert.equal(of('memos').status, 'running');
  assert.deepEqual(of('memos').containers, [{ name: 'app-memos', status: 'running', canControl: true, ip: '10.0.0.9' }]);
  assert.equal(of('immich').status, 'partial');
  assert.equal(of('immich').containers[1].ip, undefined);
  assert.equal(of('halted').status, 'stopped');
  assert.equal(of('gone').status, 'not-installed');
  assert.equal(of('gone').containers[0].status, 'not-found');
  assert.equal(of('off-7').status, 'stopped');
});

test('?app= reads only that app: by id, by display name, and a part of the box', async () => {
  const w = world({ apps, instances });
  assert.deepEqual((await w.get('?app=Immich')).map((entry) => [entry.id, entry.status]), [['immich', 'partial']]);
  assert.deepEqual([...w.requests].sort(), ['/1.0/instances/app-immich', '/1.0/instances/app-immich-db', 'lease app-immich']);
  assert.deepEqual(w.manifests, ['immich']);
  assert.equal(w.plans(), 0);
  assert.deepEqual((await w.get('?app=the%20memos')).map((entry) => entry.id), ['memos']);
  assert.deepEqual(w.requests, ['/1.0/instances/app-memos', 'lease app-memos']);
  assert.deepEqual((await w.get('?app=YouEye%20AI')).map((entry) => [entry.id, entry.status]), [['pointer', 'stopped']]);
  assert.deepEqual(w.requests, ['/1.0/instances/youeye-pointer']);
  assert.deepEqual((await w.get('?app=gone')).map((entry) => entry.status), ['not-installed']);
  assert.deepEqual(await w.get('?app=nothing'), []);
  assert.deepEqual(w.requests, []);
});

test('Incus not answering is never shown as "not installed" or as stopped', async (t) => {
  t.mock.method(console, 'error', () => {});
  const w = world({ apps: apps.slice(0, 1), instances, incusDown: true });
  for (const app of [(await w.get()).find((entry) => entry.id === 'memos')!, (await w.get('?app=memos'))[0]]) {
    assert.deepEqual(app.containers.map((c) => c.status), ['unknown']);
    assert.equal(app.status, 'unknown');
  }
});
