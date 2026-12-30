/**
 * Passes over many apps ask Incus the same number of questions however many apps there are: the storage checks of a
 * round share one look at each location (`StorageRound`), and the addresses of a pass come from one list of the
 * containers (`InstanceRound`), with a stopped container's lease kept until it is started again.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function load(file: string, mocks: Record<string, unknown>, clock: { now: number }) {
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(process.cwd(), 'src/lib', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, {
    exports, console, encodeURIComponent, decodeURIComponent, Date: { now: () => clock.now },
    require: (name: string) => mocks[name] ?? {},
  });
  return exports;
}
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** Two storage locations; `gone` ones are unplugged (Incus still says Created), `unlisted` volumes miss in the list. */
function storageBox(apps: number) {
  const clock = { now: 1_000_000 };
  const requests: string[] = [];
  const gone = new Set<string>();
  const missing = new Set<string>();
  const unlisted = new Set<string>();
  const volumes = (index: number) => ['default', 'big'].map(pool => ({ pool, name: `ye-app${index}-main-${pool}`, logicalName: pool }));
  const names = (pool: string) => Array.from({ length: apps }, (_, index) => `ye-app${index}-main-${pool}`);
  const { inspectAppStorage } = load('market/storage.ts', { '../incus/server': { async incusRequest(_method: string, route: string) {
    requests.push(route);
    const [, pool, rest] = /^\/1\.0\/storage-pools\/([^/]+)(.*)$/.exec(route)!;
    if (!rest) return { type: 'sync', metadata: { name: pool, status: 'Created' } };
    if (rest === '/resources') return gone.has(pool) ? { type: 'error', error: 'no such pool or dataset' } : { type: 'sync', metadata: {} };
    if (rest === '/volumes/custom') {
      return { type: 'sync', metadata: names(pool).filter(name => !missing.has(name) && !unlisted.has(name))
        .map(name => `/1.0/storage-pools/${pool}/volumes/custom/${name}`) };
    }
    const name = rest.split('/').pop()!;
    return missing.has(name) ? { type: 'error', error_code: 404 } : { type: 'sync', metadata: { name } };
  } } }, clock);
  const round = async () => {
    const shared = new Map();
    const results: Array<{ available: boolean; unavailable: Array<{ reason: string }> }> = [];
    for (let index = 0; index < apps; index++) results.push(plain(await inspectAppStorage(volumes(index), false, shared)));
    return results;
  };
  return { clock, requests, gone, missing, unlisted, volumes, round, inspectAppStorage };
}

test('a round of storage checks asks the same of Incus for 5 apps and for 100', async () => {
  const counts: number[] = [];
  for (const apps of [5, 100]) {
    const box = storageBox(apps);
    assert.ok((await box.round()).every(result => result.available));
    counts.push(box.requests.length);
  }
  // Each location, its space, and its list of volumes.
  assert.deepEqual(counts, [6, 6]);
});

test('an unplugged drive is noticed in the next round, and during a long one', async () => {
  const box = storageBox(3);
  assert.ok((await box.round()).every(result => result.available));
  box.gone.add('big');
  for (const result of await box.round()) {
    assert.equal(result.available, false);
    assert.deepEqual(result.unavailable.map(one => one.reason), ['pool-disconnected']);
  }
  box.gone.clear();
  const shared = new Map();
  assert.equal((await box.inspectAppStorage(box.volumes(0), false, shared)).available, true);
  box.gone.add('big');
  box.clock.now += 5_001;
  assert.equal((await box.inspectAppStorage(box.volumes(1), false, shared)).available, false);
});

test('a volume the list does not show is read on its own before it counts as missing', async () => {
  const box = storageBox(3);
  box.unlisted.add('ye-app1-main-big');
  assert.ok((await box.round()).every(result => result.available));
  assert.ok(box.requests.includes('/1.0/storage-pools/big/volumes/custom/ye-app1-main-big'));
  box.missing.add('ye-app2-main-default');
  const results = await box.round();
  assert.deepEqual(results.map(result => result.available), [true, true, false]);
  assert.deepEqual(results[2].unavailable.map(one => one.reason), ['volume-missing']);
});

test('a check of ownership still reads every volume itself', async () => {
  const box = storageBox(1);
  await assert.rejects(box.inspectAppStorage(box.volumes(0), true, new Map()));
  assert.ok(box.requests.includes('/1.0/storage-pools/default/volumes/custom/ye-app0-main-default'));
});

/** Apps that are off, each on its own network with a lease. */
function addressBox(apps: number) {
  const clock = { now: 1_000_000 };
  const requests: string[] = [];
  const records = Array.from({ length: apps }, (_, index) => ({
    name: `app-${index}`, status: 'Stopped', last_used_at: '2026-01-01T00:00:00Z', expanded_devices: {
      eth0: { type: 'nic', network: `net${index}`, hwaddr: `00:16:3e:00:00:${index.toString(16).padStart(2, '0')}` },
    },
  }));
  const noLease = new Set<string>();
  const server = { async incusRequest(_method: string, route: string) {
    requests.push(route);
    if (route === '/1.0/instances?recursion=1') return { type: 'sync', metadata: structuredClone(records) };
    const network = /^\/1\.0\/networks\/net(\d+)\/leases$/.exec(route);
    if (!network) throw new Error(`unexpected ${route}`);
    const nic = records[Number(network[1])].expanded_devices.eth0;
    return { type: 'sync', metadata: noLease.has(nic.network) ? [] : [{ hwaddr: nic.hwaddr, address: `10.0.${network[1]}.2` }] };
  } };
  const addresses = load('incus/container-ip.ts', { './server': server, './static-ips': { getSystemStaticIP: async () => null },
    './ipv4': { isUsableIPv4: (value: string) => /^\d+(\.\d+){3}$/.test(value) } }, clock);
  const rounds = load('incus/instance-round.ts', { './server': server }, clock);
  const pass = async () => {
    const round = {};
    const found: Array<string | null> = [];
    for (const { name } of records) found.push((await addresses.listedNICAddress(await rounds.instanceInRound(round, name))).address);
    return found;
  };
  return { clock, requests, records, noLease, pass };
}

test('the addresses of a pass: one list for 5 stopped apps and for 100, once their leases were read', async () => {
  for (const apps of [5, 100]) {
    const box = addressBox(apps);
    box.noLease.add('net1');
    const first = await box.pass();
    assert.equal(first[0], '10.0.0.2');
    assert.equal(first[1], null);
    box.requests.length = 0;
    box.clock.now += 60 * 60_000;
    assert.deepEqual(await box.pass(), first);
    assert.deepEqual(box.requests, ['/1.0/instances?recursion=1'], `${apps} apps`);
  }
});

test('an app started since gets its lease read again, also one that had none', async () => {
  const box = addressBox(3);
  box.noLease.add('net1');
  await box.pass();
  box.noLease.clear();
  box.requests.length = 0;
  Object.assign(box.records[1], { status: 'Running', last_used_at: '2026-01-02T00:00:00Z' });
  assert.equal((await box.pass())[1], '10.0.1.2');
  assert.deepEqual(box.requests, ['/1.0/instances?recursion=1', '/1.0/networks/net1/leases']);
});

/** Installed apps of which every fifth wants a `search` provider and one provides it. */
function connectionBox(apps: number) {
  const clock = { now: 1_000_000 };
  const reads = { lists: 0, manifests: [] as string[], instances: 0 };
  const ids = Array.from({ length: apps }, (_, index) => `app${index}`);
  const wants = (id: string) => Number(id.slice(3)) % 5 === 1 ? [{ type: 'search', defaultPort: 80 }] : [];
  const { pushConnectionsToUI } = load('bridges/manager.ts', {
    'fs/promises': { readFile: async () => 'token' },
    './store': { getBridgesForApp: async () => [] }, './internet-store': { listInternetGrants: async () => [] },
    '../market/metadata': {
      readInstallMetadata: async (appId: string) => ({ appId }),
      listInstalledApps: async () => { reads.lists++; return ids.map(appId => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}` }] })); },
    },
    '../market/frozen-manifest': { readInstalledAppManifest: async (id: string) => {
      reads.manifests.push(id);
      return { metadata: { name: id }, wants: wants(id), provides: id === 'app0' ? [{ type: 'search' }] : [], containers: [{ port: 8080 }] };
    } },
    '../market/connection-port': { connectionPort: ({ port }: { port?: number }) => port },
    './environment': { primaryConnectionContainer: () => null },
    './suggestions': { disconnectedTargets: async () => new Set<string>() },
    './connection-projection': { sameConnectionProjection: (observed: { available: number }, now: { available: unknown[] }) => observed.available === now.available.length },
    '../incus/server': { getContainerIP: async () => '10.0.0.2' },
    '../incus/container-ip': { getContainerIP: async () => '10.0.0.2', runningInstanceAddress: async () => ({ address: '10.0.0.3' }) },
    '../incus/instance-round': { INSTANCE_ROUND_FRESH_MS: 5_000, instanceInRound: async () => { reads.instances++; return { name: 'app-app0' }; } },
  }, clock);
  const pass = async () => {
    const round = {};
    for (const id of ids) await pushConnectionsToUI(id, { required: true, auditOnly: true, round, observed: { available: wants(id).length } });
  };
  return { reads, pass, clock, pushConnectionsToUI };
}

test('a pass over the connections lists the installed apps once and reads each manifest once, with 5 apps and with 100', async () => {
  for (const apps of [5, 100]) {
    const box = connectionBox(apps);
    await box.pass();
    assert.equal(box.reads.lists, 1, `${apps} apps`);
    assert.equal(box.reads.manifests.length, apps);
    assert.equal(new Set(box.reads.manifests).size, apps);
  }
});

test('an app that wants no connection looks up no other app, also outside a pass', async () => {
  const box = connectionBox(100);
  await box.pushConnectionsToUI('app0', { required: true, auditOnly: true, observed: { available: 0 } });
  assert.equal(box.reads.lists, 0);
  assert.deepEqual([...new Set(box.reads.manifests)], ['app0']);
});

test('a pass that takes long reads the installed apps again', async () => {
  const box = connectionBox(5);
  const round = {};
  const one = () => box.pushConnectionsToUI('app1', { required: true, auditOnly: true, round, observed: { available: 1 } });
  await one(); await one();
  assert.equal(box.reads.lists, 1);
  box.clock.now += 5_001;
  await one();
  assert.equal(box.reads.lists, 2);
});

test('a Drive pass lists the volumes of each location once for the Homes, those set aside, the disks and the folders', async () => {
  const requests: string[] = [];
  const volume = (name: string, config: Record<string, string>) => ({ name, type: 'custom', config, used_by: [] });
  const person = '10000000-0000-4000-8000-000000000001';
  const own = { 'user.youeye.person': person, 'user.youeye.drive_uid': '20001', 'user.youeye.backup': 'false' };
  const server = { async incusRequest(_method: string, route: string) {
    requests.push(route);
    return { type: 'sync', metadata: route.includes('/big/') ? [volume('ye-shared-media', { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media' })] : [
      volume(`ye-home-${person}`, { ...own, 'user.youeye.kind': 'home' }),
      volume('ye-replaced-one', { ...own, 'user.youeye.kind': 'home' }),
      volume(`ye-timemachine-${person}`, { ...own, 'user.youeye.kind': 'time-machine' }),
    ] };
  } };
  let changes = 7;
  const noted: number[] = [];
  const places = { storagePlacesChanges: () => changes, awayPlaces: () => ({}), chosenPlace: (all: unknown[]) => all[0],
    noteFoundPlaces: async (_found: unknown, options: { changes: number }) => { noted.push(options.changes); return null; } };
  const clock = { now: 1_000_000 };
  const constants = { HOME_POOL: 'default', HOME_VOLUME_PREFIX: 'ye-home-', PERSON_UID_MIN: 20_000, PERSON_UID_MAX: 59_999 };
  const locations = { listStorageLocations: async () => [{ id: 'default' }, { id: 'big' }], unreachableAppStorage: async () => [] };
  const homes = load('drive/homes.ts', { '@/lib/incus/server': server, '@/lib/storage-places': places, './constants': constants, '@/lib/market/storage': locations }, clock);
  const disks = load('drive/time-machine.ts', { '@/lib/storage-places': places, './constants': constants, './homes': homes }, clock);
  const storage = load('market/storage.ts', { '../incus/server': server, '../storage-places': places, '../drive/homes': homes }, clock);
  const round = {};
  assert.equal((await homes.listHomes(round)).length, 1);
  // A folder made or deleted while the pass runs: the list is from before it, and says so to the record of places.
  changes = 8;
  await disks.listBackupDisks(round);
  assert.deepEqual(plain((await storage.listSharedFolderVolumes({ sizes: false, round })).map((folder: { group: string }) => folder.group)), ['media']);
  assert.equal((await homes.listHomesAside(round)).length, 1);
  assert.deepEqual(requests, ['default', 'big'].map(pool => `/1.0/storage-pools/${pool}/volumes/custom?recursion=1`));
  assert.deepEqual(noted, [7, 7, 7]);
  // Without a round each asks for itself.
  await homes.listHomes();
  assert.equal(requests.length, 4);
});
