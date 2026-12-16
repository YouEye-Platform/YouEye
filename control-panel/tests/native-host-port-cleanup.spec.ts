// Run: node --import tsx --test tests/native-host-port-cleanup.spec.ts
// At each Control Panel start, the host port the Market's native deploy used to add (`port<N>`, bind host,
// tcp:0.0.0.0:<N>) is removed from app instances, and nothing else is touched. So is the old routing table's
// `lan-web` (bind host or absent, tcp:0.0.0.0:<any port>), from app instances and from the platform's youeye-* containers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
type Devices = Record<string, Record<string, string>>;
type Instance = { name: string; config: Record<string, string>; devices: Devices; profiles: string[] };
type Body = Partial<Instance>;
type Lock = <T>(appId: string, work: () => Promise<T>) => Promise<T>;
type Cleanup = {
  isUnintendedAppHostPort: (name: string, device: Record<string, string> | undefined) => boolean;
  isLeftoverLanPort: (name: string, device: Record<string, string> | undefined) => boolean;
  removeAppHostPorts: (records: () => Promise<Map<string, string>>, lock: Lock) => Promise<string[]>;
  removePlatformLanPorts: () => Promise<string[]>;
};

function load(file: string, mocks: Record<string, unknown>): Cleanup {
  const exports = {};
  const code = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  // The one Incus operation wait is the real one, over the fixture's Incus.
  const require = (id: string) => mocks[id]
    ?? (id === '@/lib/incus/operations' ? load('src/lib/incus/operations.ts', { './server': mocks['@/lib/incus/server'] }) : {});
  vm.runInNewContext(code, { exports, console: { ...console, log: () => {}, warn: () => {} }, encodeURIComponent, require });
  return exports as Cleanup;
}

// Objects made inside the loaded module come from another realm: compare them as JSON.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
// The old toggle's device: no bind key (Incus's default is host), any port, to the app's web port.
const lanWeb = (port: number, webPort = 80) => ({ type: 'proxy', listen: `tcp:0.0.0.0:${port}`, connect: `tcp:127.0.0.1:${webPort}` });
const hostPort = (port: number) => ({ type: 'proxy', bind: 'host', listen: `tcp:0.0.0.0:${port}`, connect: `tcp:127.0.0.1:${port}` });
const keep = {
  eth0: { type: 'nic', network: 'app-notes', name: 'eth0' },
  'net-wiki': { type: 'nic', network: 'app-wiki', name: 'eth1' },
  volume0: { type: 'disk', pool: 'default', source: 'app-notes-data', path: '/data' },
  local: { type: 'proxy', bind: 'host', listen: 'tcp:127.0.0.1:3001', connect: 'tcp:127.0.0.1:3001' },
  port5432: { type: 'proxy', bind: 'instance', listen: 'tcp:0.0.0.0:5432', connect: 'tcp:10.0.0.2:5432' },
  port9000: { type: 'proxy', bind: 'host', listen: 'tcp:127.0.0.1:9000', connect: 'tcp:127.0.0.1:9000' },
  port8443: { type: 'proxy', bind: 'host', listen: 'tcp:0.0.0.0:8443', connect: 'tcp:127.0.0.1:443' },
};

function fixture(instances: Record<string, Instance>, options: {
  putError?: string; busy?: string;
  /** After each read of one instance with its ETag (Spine's port3000 repair, say): may change it before the PUT. */
  afterRead?: (name: string, instance: Instance, reads: number) => void;
} = {}) {
  const writes: Array<{ method: string; route: string; body?: Body; lockedBy?: string }> = [];
  const locked: string[] = [];
  let holder: string | undefined;
  // The app's lifecycle lock: refuses a busy app, records who held it during each write.
  const lock: Lock = async (appId, work) => {
    locked.push(appId);
    if (appId === options.busy) throw new Error(`app ${appId} is busy`);
    holder = appId;
    try { return await work(); } finally { holder = undefined; }
  };
  // Incus's ETag: a hash of what a PUT can change; a PUT with an If-Match that no longer matches is refused (412).
  const etag = (instance: Instance) => `"${JSON.stringify([instance.config, instance.devices, instance.profiles])}"`;
  const reads = new Map<string, number>();
  const request = async (method: string, route: string, body?: Body, requestOptions?: { etag?: boolean; ifMatch?: string }): Promise<object> => {
    if (method === 'GET' && route === '/1.0/instances?recursion=1') {
      return { type: 'sync', metadata: Object.values(instances).map((i) => structuredClone(i)) };
    }
    const name = decodeURIComponent(route.split('/').pop()!);
    if (method === 'GET') {
      if (!instances[name]) return { type: 'error', error_code: 404 };
      const answer = { type: 'sync', metadata: structuredClone(instances[name]), ...(requestOptions?.etag ? { etag: etag(instances[name]) } : {}) };
      if (requestOptions?.etag) {
        reads.set(name, (reads.get(name) ?? 0) + 1);
        options.afterRead?.(name, instances[name], reads.get(name)!);
      }
      return answer;
    }
    writes.push({ method, route, body, lockedBy: holder });
    if (method === 'PUT') {
      if (options.putError === name) return { type: 'error', error: 'refused' };
      if (requestOptions?.ifMatch && requestOptions.ifMatch !== etag(instances[name])) {
        return { type: 'error', error_code: 412, error: 'ETag doesn\'t match' };
      }
      instances[name] = { ...instances[name], ...body };
      return { type: 'sync' };
    }
    if (method === 'PATCH') {
      // Incus merges a PATCH's devices into the instance's.
      instances[name].devices = { ...instances[name].devices, ...body?.devices };
      return { type: 'sync' };
    }
    throw new Error(`unexpected ${method} ${route}`);
  };
  const api = load('src/lib/infrastructure/security-posture.ts', {
    '@/lib/incus/server': { incusRequest: request },
    '@/lib/incus/static-ips': {},
    '@/lib/market/instance-ownership': { APP_TAG: 'user.youeye.app_id' },
  });
  const run = (records: Record<string, string> | (() => Promise<Map<string, string>>) = {}) =>
    api.removeAppHostPorts(typeof records === 'function' ? records : async () => new Map(Object.entries(records)), lock);
  return { api, run, writes, instances, locked, control: () => api.removePlatformLanPorts() };
}

const app = (name: string, devices: Devices, config: Record<string, string> = { 'user.youeye.app_id': 'notes' }) =>
  ({ name, config, devices, profiles: ['default'], architecture: 'x86_64', ephemeral: false, stateful: false, description: '' });

test('the exact host-port shape is recognised and nothing like it', () => {
  const { api } = fixture({});
  assert.equal(api.isUnintendedAppHostPort('port3000', hostPort(3000)), true);
  assert.equal(api.isUnintendedAppHostPort('port3001', hostPort(3001)), true);
  for (const [name, device] of Object.entries(keep)) assert.equal(api.isUnintendedAppHostPort(name, device), false, name);
  assert.equal(api.isUnintendedAppHostPort('port3000', hostPort(3001)), false);
  assert.equal(api.isUnintendedAppHostPort('port3000', { ...hostPort(3000), type: 'nic' }), false);
  assert.equal(api.isUnintendedAppHostPort('port3000', undefined), false);
  assert.equal(api.isUnintendedAppHostPort('port03000', hostPort(3000)), false);
});

test('the old toggle\'s lan-web on every address of the host is recognised, and nothing like it', () => {
  const { api } = fixture({});
  assert.equal(api.isLeftoverLanPort('lan-web', lanWeb(8443)), true);
  assert.equal(api.isLeftoverLanPort('lan-web', lanWeb(18080, 3000)), true);
  assert.equal(api.isLeftoverLanPort('lan-web', { ...lanWeb(8443), bind: 'host' }), true);
  assert.equal(api.isLeftoverLanPort('lan-web', { ...lanWeb(8443), listen: 'tcp:127.0.0.1:8443' }), false);
  assert.equal(api.isLeftoverLanPort('lan-web', { ...lanWeb(8443), bind: 'instance' }), false);
  assert.equal(api.isLeftoverLanPort('lan-web', { ...lanWeb(8443), type: 'nic' }), false);
  assert.equal(api.isLeftoverLanPort('lan-web', undefined), false);
  assert.equal(api.isLeftoverLanPort('lan-web2', lanWeb(8443)), false);
  for (const [name, device] of Object.entries(keep)) assert.equal(api.isLeftoverLanPort(name, device), false, name);
  assert.equal(api.isUnintendedAppHostPort('lan-web', lanWeb(8443)), false);
});

test('removes the host port of tagged and recorded app instances and keeps every other device', async () => {
  const f = fixture({
    'app-notes': app('app-notes', { ...keep, port3000: hostPort(3000) }),
    // Installed before ownership tags: recognised by its install record.
    'app-search': app('app-search', { eth0: keep.eth0, port3001: hostPort(3001) }, {}),
  });
  const removed = await f.run({ 'app-search': 'search' });
  assert.deepEqual([...removed].sort(), ['app-notes/port3000', 'app-search/port3001']);
  assert.deepEqual(plain(f.instances['app-notes'].devices), keep);
  assert.deepEqual(plain(f.instances['app-search'].devices), { eth0: keep.eth0 });
  // A full PUT that keeps config and profiles (a PATCH cannot remove a device).
  assert.ok(f.writes.every((w) => w.method === 'PUT'));
  // Each write ran under the lock of the app that owns the instance.
  assert.deepEqual(f.writes.map((w) => [w.route, w.lockedBy]).sort(),
    [['/1.0/instances/app-notes', 'notes'], ['/1.0/instances/app-search', 'search']]);
  assert.deepEqual(plain(f.instances['app-notes'].config), { 'user.youeye.app_id': 'notes' });
  assert.deepEqual(plain(f.instances['app-notes'].profiles), ['default']);

  // A second run finds nothing and writes nothing.
  const writes = f.writes.length;
  assert.deepEqual([...await f.run({ 'app-search': 'search' })], []);
  assert.equal(f.writes.length, writes);
});

test('removes an app\'s lan-web on any port, keeps one on 127.0.0.1 or inside the instance, and a second run is a no-op', async () => {
  const f = fixture({
    'app-notes': app('app-notes', { ...keep, 'lan-web': lanWeb(8443) }),
    'app-wiki': app('app-wiki', { eth0: keep.eth0, 'lan-web': { ...lanWeb(18080), listen: 'tcp:127.0.0.1:18080' } },
      { 'user.youeye.app_id': 'wiki' }),
    'app-chat': app('app-chat', { eth0: keep.eth0, 'lan-web': { ...lanWeb(18081), bind: 'instance' } },
      { 'user.youeye.app_id': 'chat' }),
    // Both shapes on one instance: one PUT removes both.
    'app-search': app('app-search', { eth0: keep.eth0, port3001: hostPort(3001), 'lan-web': lanWeb(9999, 3001) }, {}),
  });
  const removed = await f.run({ 'app-search': 'search' });
  assert.deepEqual([...removed].sort(), ['app-notes/lan-web', 'app-search/lan-web', 'app-search/port3001']);
  assert.deepEqual(plain(f.instances['app-notes'].devices), keep);
  assert.deepEqual(plain(f.instances['app-search'].devices), { eth0: keep.eth0 });
  assert.equal(f.instances['app-wiki'].devices['lan-web'].listen, 'tcp:127.0.0.1:18080');
  assert.equal(f.instances['app-chat'].devices['lan-web'].bind, 'instance');
  assert.deepEqual(f.writes.map((w) => [w.method, w.route, w.lockedBy]).sort(),
    [['PUT', '/1.0/instances/app-notes', 'notes'], ['PUT', '/1.0/instances/app-search', 'search']]);
  assert.deepEqual(f.locked.sort(), ['notes', 'search'], 'no lock taken for an app with nothing to remove');

  const writes = f.writes.length;
  assert.deepEqual([...await f.run({ 'app-search': 'search' })], []);
  assert.equal(f.writes.length, writes);
});

test('platform containers and instances of no app are never touched', async () => {
  let recordsRead = 0;
  const f = fixture({
    'youeye-caddy': app('youeye-caddy', { port80: hostPort(80), port443: hostPort(443) }, {}),
    'youeye-control': app('youeye-control', { port3000: hostPort(3000), 'lan-web': lanWeb(18300, 3000) },
      { 'user.youeye.app_id': 'notes' }),
    'someones-vm': app('someones-vm', { port8080: hostPort(8080), 'lan-web': lanWeb(8081) }, {}),
    'app-clean': app('app-clean', keep),
  });
  assert.deepEqual([...await f.run(async () => { recordsRead++; return new Map([['app-clean', 'clean']]); })], []);
  assert.deepEqual(f.writes, []);
  assert.equal(f.instances['youeye-caddy'].devices.port80.listen, 'tcp:0.0.0.0:80');
  assert.equal(recordsRead, 1);
  assert.deepEqual(f.locked, [], 'no app lock taken for an instance of no app');
  // With nothing of the shape anywhere, the install records are not even read.
  const clean = fixture({ 'app-clean': app('app-clean', keep) });
  await clean.run(async () => { throw new Error('records read'); });
});

test('a refused removal is reported and the other apps are still cleaned', async () => {
  const f = fixture({
    'app-notes': app('app-notes', { eth0: keep.eth0, port3001: hostPort(3001) }),
    'app-wiki': app('app-wiki', { eth0: keep.eth0, port3002: hostPort(3002) }, { 'user.youeye.app_id': 'wiki' }),
  }, { putError: 'app-notes' });
  await assert.rejects(f.run(), /app-notes: .*refused.*/);
  assert.equal(f.instances['app-notes'].devices.port3001.listen, 'tcp:0.0.0.0:3001');
  assert.deepEqual(plain(f.instances['app-wiki'].devices), { eth0: keep.eth0 });
});

test('an app busy with an operation keeps its port until the next start, and the others are cleaned', async () => {
  const f = fixture({
    'app-notes': app('app-notes', { eth0: keep.eth0, port3001: hostPort(3001) }),
    'app-wiki': app('app-wiki', { eth0: keep.eth0, port3002: hostPort(3002) }, { 'user.youeye.app_id': 'wiki' }),
  }, { busy: 'notes' });
  await assert.rejects(f.run(), /Host ports left in place \(1 removed\): app-notes: (Error: )?app notes is busy/);
  assert.equal(f.instances['app-notes'].devices.port3001.listen, 'tcp:0.0.0.0:3001');
  assert.ok(f.writes.every((w) => w.route !== '/1.0/instances/app-notes'), 'nothing written to the busy app');
  assert.deepEqual(plain(f.instances['app-wiki'].devices), { eth0: keep.eth0 });
});

const controlPort = { type: 'proxy', bind: 'host', listen: 'tcp:127.0.0.1:3000', connect: 'tcp:127.0.0.1:3000' };
const control = (devices: Devices) => app('youeye-control', devices, {});

test('youeye-control loses its lan-web, and port3000 and its other devices stay as they were', async () => {
  const f = fixture({
    'youeye-control': control({ eth0: keep.eth0, port3000: controlPort, 'lan-web': lanWeb(18300, 3000) }),
    'app-notes': app('app-notes', { ...keep, 'lan-web': lanWeb(8443) }),
  });
  assert.deepEqual([...await f.control()], ['youeye-control/lan-web']);
  assert.deepEqual(plain(f.instances['youeye-control'].devices), { eth0: keep.eth0, port3000: controlPort });
  assert.equal(f.instances['youeye-control'].devices.port3000.listen, 'tcp:127.0.0.1:3000');
  // One full PUT of youeye-control that keeps its config and profiles; no app is touched.
  assert.deepEqual(f.writes.map((w) => [w.method, w.route]), [['PUT', '/1.0/instances/youeye-control']]);
  assert.deepEqual(plain(f.instances['youeye-control'].profiles), ['default']);
  assert.ok(f.instances['app-notes'].devices['lan-web'], 'apps are removeAppHostPorts\' (under their lock)');
  assert.deepEqual(f.locked, []);

  // A second run is a no-op.
  assert.deepEqual([...await f.control()], []);
  assert.equal(f.writes.length, 1);
});

test('a port3000 repair between the read and the PUT is kept: the stale PUT is refused, the instance read again', async () => {
  const stale = { ...controlPort, listen: 'tcp:0.0.0.0:3000' };
  const f = fixture({ 'youeye-control': control({ eth0: keep.eth0, port3000: stale, 'lan-web': lanWeb(18300, 3000) }) }, {
    // Spine repairs port3000 right after the first read, as RepairControlPanelPortProxy can.
    afterRead: (_name, instance, reads) => {
      if (reads === 1) instance.devices = { ...instance.devices, port3000: controlPort };
    },
  });
  assert.deepEqual([...await f.control()], ['youeye-control/lan-web']);
  assert.deepEqual(plain(f.instances['youeye-control'].devices), { eth0: keep.eth0, port3000: controlPort });
  // The first PUT (from the stale read) was refused; the second wrote the repaired port3000 back as it was.
  assert.deepEqual(f.writes.map((w) => w.method), ['PUT', 'PUT']);
});

test('an instance that keeps changing is left after three tries, with why', async () => {
  const f = fixture({ 'youeye-control': control({ eth0: keep.eth0, port3000: controlPort, 'lan-web': lanWeb(18300, 3000) }) }, {
    afterRead: (_name, instance, reads) => { instance.config = { ...instance.config, 'user.counter': String(reads) }; },
  });
  await assert.rejects(f.control(), /Host port of youeye-control could not be removed: ETag doesn't match/);
  assert.equal(f.writes.length, 3);
  assert.ok(f.instances['youeye-control'].devices['lan-web']);
});

test('the infrastructure containers lose a lan-web too, Caddy\'s own listeners and instances of no app stay', async () => {
  const caddyPorts = { port80: hostPort(80), port443: hostPort(443) };
  const f = fixture({
    'youeye-pihole': app('youeye-pihole', { eth0: keep.eth0, 'lan-web': lanWeb(8053, 80) }, {}),
    'youeye-caddy': app('youeye-caddy', caddyPorts, {}),
    'youeye-control': control({ port3000: controlPort }),
    'someones-vm': app('someones-vm', { 'lan-web': lanWeb(8081) }, {}),
  });
  assert.deepEqual([...await f.control()], ['youeye-pihole/lan-web']);
  assert.deepEqual(plain(f.instances['youeye-pihole'].devices), { eth0: keep.eth0 });
  assert.deepEqual(plain(f.instances['youeye-caddy'].devices), caddyPorts);
  assert.ok(f.instances['someones-vm'].devices['lan-web'], 'not a platform container');
  assert.deepEqual(f.writes.map((w) => w.route), ['/1.0/instances/youeye-pihole']);
});

test('youeye-control: a lan-web on 127.0.0.1 or inside the instance, and the port3000 device, are kept', async () => {
  const f = fixture({
    'youeye-control': control({ port3000: controlPort, 'lan-web': { ...lanWeb(18300, 3000), listen: 'tcp:127.0.0.1:18300' } }),
  });
  assert.deepEqual([...await f.control()], []);
  const g = fixture({ 'youeye-control': control({ port3000: controlPort, 'lan-web': { ...lanWeb(18300, 3000), bind: 'instance' } }) });
  assert.deepEqual([...await g.control()], []);
  assert.deepEqual([...f.writes, ...g.writes], []);
});

test('youeye-control: a refused removal is an error and leaves the device', async () => {
  const f = fixture({ 'youeye-control': control({ port3000: controlPort, 'lan-web': lanWeb(18300, 3000) }) },
    { putError: 'youeye-control' });
  await assert.rejects(f.control(), /LAN ports left in place \(0 removed\): youeye-control: .*Host port of youeye-control could not be removed: refused/);
  assert.equal(f.instances['youeye-control'].devices['lan-web'].listen, 'tcp:0.0.0.0:18300');
});

test('the Control Panel runs the cleanups at start, after update recovery and before the app reconciler', () => {
  const source = read('src/instrumentation.ts');
  const recovery = source.indexOf('reconcileAppUpdateOperations()');
  const cleanup = source.indexOf('removeAppHostPorts()');
  const controlCleanup = source.indexOf('removePlatformLanPorts()');
  const reconciler = source.indexOf('startAppReconciler()');
  assert.ok(recovery > 0 && recovery < cleanup && cleanup < controlCleanup && controlCleanup < reconciler);
});
