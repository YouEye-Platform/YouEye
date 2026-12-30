/** One container's details and log (docs/control-panel.md "Usage"): what is told, and that no secret and no other path is. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';
import * as details from '../src/lib/containers/details';
import * as inventoryModule from '../src/lib/containers/inventory';
import type { ContainerEntry } from '../src/lib/containers/inventory';
import type { InstallMetadata } from '../src/lib/market/types';

const MARK = 'marker-that-must-not-be-told';
const entry = (name: string, more: Partial<ContainerEntry> = {}): ContainerEntry => ({ project: 'default', name, kind: 'app', state: 'running',
  since: '2027-01-30T08:00:00.000Z', image: { name: 'docker.io/example/photos', version: '2.1' }, trouble: null, restart: 'yes', appId: 'photos', role: 'main', part: 'main', ...more });
const photos = { appId: 'photos', subdomain: 'photos', domain: 'box.example', containers: [{ name: 'main', containerName: 'app-photos', type: 'oci', primary: true }] } as unknown as InstallMetadata;
const names = (en: string) => ({ en, ru: en, es: en, de: en, fr: en });
const household = { spaces: { media: { names: names('Media'), firstSeen: '' } }, folders: { films: { space: 'media', at: 'Films', names: names('Films'), icon: 'film', firstSeen: '', firstApp: 'x' } } };

const instance = {
  expanded_config: {
    'environment.DB_PASSWORD': MARK, 'cloud-init.user-data': MARK, 'user.note': MARK, 'limits.memory': '2GiB', 'limits.cpu': '0-1,3', 'raw.lxc': MARK },
  config: { 'environment.API_KEY': MARK },
  expanded_devices: {
    root: { type: 'disk', path: '/', pool: 'default' },
    volume0: { type: 'disk', path: '/data', pool: 'default', source: 'ye-photos-main-data', 'raw.mount.options': MARK },
    volume1: { type: 'disk', path: '/films', pool: 'default', source: 'ye-shared-media/Films', readonly: 'true' },
    config: { type: 'disk', path: '/etc/app.conf', source: `/var/lib/youeye/${MARK}`, readonly: 'true' },
    'port-sync-tcp': { type: 'proxy', bind: 'host', listen: 'tcp:192.0.2.10:8384', connect: 'tcp:10.0.0.5:8384', 'security.uid': MARK },
    'port-find-udp': { type: 'proxy', listen: 'udp:0.0.0.0:21027', connect: 'udp:10.0.0.5:21027' },
    door: { type: 'proxy', bind: 'host', listen: 'tcp:10.0.0.1:8930', connect: 'tcp:10.0.0.9:8930' },
    ai: { type: 'proxy', bind: 'instance', listen: 'tcp:0.0.0.0:11434', connect: 'tcp:10.0.0.9:80' },
    usb: { type: 'unix-char', source: `/dev/${MARK}` },
  },
};
const state = { network: {
  lo: { addresses: [{ family: 'inet', address: '127.0.0.1', scope: 'local' }] },
  eth0: { addresses: [{ family: 'inet6', address: 'fd00::5', scope: 'global' }, { family: 'inet', address: '10.0.0.5', scope: 'global' }, { family: 'inet6', address: 'fe80::1', scope: 'link' }] },
  lan0: { addresses: [{ family: 'inet', address: '192.0.2.44', scope: 'global' }] } } };
const base = (more: Partial<details.DetailInput> = {}): details.DetailInput => ({
  entry: entry('app-photos'), instance, state, app: photos, household, boxAddress: '192.0.2.10',
  snapshots: [{ name: 'app-photos/by-hand', created_at: '2027-01-02T10:00:00Z', description: MARK }],
  volumes: new Map([
    ['default/ye-photos-main-data', { kind: 'app', snapshots: [{ name: 'update-7f', created_at: '2027-01-29T03:10:00Z', description: 'youeye-app-update:7f' }] }],
    ['default/ye-shared-media', { kind: 'shared', folder: 'media', snapshots: [{ name: 'hourly', created_at: '2027-01-29T03:10:00Z' }] }]]),
  bytes: { root: 900, volume: (_pool, name) => (name === 'ye-photos-main-data' ? 4_000 : null) }, ...more });

test('what a container is made of, and nothing that is secret', () => {
  const told = details.detailsOf(base());
  assert.ok(!JSON.stringify(told).includes(MARK));
  assert.deepEqual(told.addresses.map((address) => [address.address, address.network]), [['10.0.0.5', 'box'], ['192.0.2.44', 'home'], ['fd00::5', 'box']]);
  assert.deepEqual(told.ports, [{ protocol: 'tcp', port: 8384 }, { protocol: 'udp', port: 21027 }]);
  assert.deepEqual(told.reach, { by: 'address', addresses: ['photos.box.example'] });
  assert.deepEqual(told.disks, [
    { kind: 'root', bytes: 900 },
    { kind: 'volume', name: 'ye-photos-main-data', path: '/data', readOnly: false, bytes: 4_000 },
    { kind: 'folder', folder: 'films', names: names('Films'), path: '/films', readOnly: true },
    { kind: 'host', path: '/etc/app.conf', readOnly: true }]);
  // Older versions of a household folder are the folder's, not this container's.
  assert.deepEqual(told.snapshots, [
    { name: 'update-7f', at: '2027-01-29T03:10:00.000Z', why: 'before-update' }, { name: 'by-hand', at: '2027-01-02T10:00:00.000Z', why: null }]);
  assert.deepEqual(told.limits, { memoryBytes: 2 * 2 ** 30, cores: 3 });
});

test('values that are not what they should be are left out', () => {
  const told = details.detailsOf(base({ instance: { expanded_config: { 'limits.memory': MARK, 'limits.cpu': MARK },
    expanded_devices: { a: { type: 'disk', path: `x${MARK}`, source: 'y' }, b: { type: 'proxy', listen: `unix:/${MARK}` }, c: { type: 'disk', path: '/v', pool: 'default', source: 'plain' } } },
    state: { network: { eth0: { addresses: [{ family: 'inet', address: MARK, scope: 'global' }] } } } }));
  assert.ok(!JSON.stringify(told).includes(MARK));
  assert.deepEqual([told.addresses, told.ports, told.limits], [[], [], {}]);
  assert.deepEqual(told.disks, [{ kind: 'volume', name: 'plain', path: '/v', readOnly: false, bytes: null }]);
  // Health's own limit for as long as memory is short is no limit of the container.
  assert.deepEqual(details.detailsOf(base({ instance: { expanded_config: { 'limits.memory': '200MB', 'limits.memory.enforce': 'soft' } } })).limits, {});
});

test('who gets to each kind of container', () => {
  const reach = (more: Partial<ContainerEntry>, app?: InstallMetadata) => details.detailsOf(base({ entry: entry('x', more), app })).reach.by;
  assert.equal(reach({}, photos), 'address');
  assert.equal(reach({}, { ...photos, noWebAddress: true }), 'own-app');
  assert.equal(reach({ role: 'database' }, photos), 'own-app');
  assert.equal(reach({ kind: 'youeye', youeye: 'caddy' }), 'every-page');
  assert.equal(reach({ kind: 'youeye', youeye: 'pihole' }), 'names');
  assert.equal(reach({ kind: 'youeye', youeye: 'database' }), 'youeye');
  assert.equal(reach({ kind: 'kept', kept: 'app-update' }), 'nobody');
  assert.equal(reach({ kind: 'unknown' }), 'nobody');
});

class SpineAPIError extends Error { constructor(message: string, readonly statusCode: number) { super(message); } }

function reader(containers: ContainerEntry[], more: { log?: () => unknown; gone?: () => boolean } = {}) {
  const asked: string[] = [];
  const loaded = loadSource('lib/containers/read-details.ts', (name) => {
    if (name === './details') return details;
    if (name === './inventory') return inventoryModule;
    if (name === './read') return { readInventory: async (fresh?: boolean) => ({ inventory: { containers: fresh && more.gone?.() ? [] : containers }, apps: [photos] }) };
    if (name === '@/lib/incus/server') return { incusRequest: async (_method: string, path: string) => {
      asked.push(path);
      if (path.includes('/state')) return { type: 'sync', metadata: state };
      if (path.includes('/snapshots')) return { type: 'sync', metadata: [] };
      return { type: 'sync', metadata: instance };
    } };
    if (name === '@/lib/market/app-ports') return { boxAddress: () => '192.0.2.10' };
    if (name === '@/lib/market/household-folders') return { readHouseholdRecord: async () => household, emptyHouseholdRecord: () => ({ spaces: {}, folders: {} }) };
    if (name === '@/lib/usage/read') return {
      readSpineNow: async () => ({ storage: { containers: [{ project: 'default', name: 'app-photos', bytes: 900 }], volumes: [{ project: 'default', pool: 'default', name: 'ye-photos-main-data', bytes: 4_000 }] } }),
      readVolumes: async () => [{ project: 'default', pool: 'default', name: 'ye-photos-main-data', config: { 'user.youeye.kind': 'app' }, usedBy: [] }] };
    if (name === '@/lib/spine/client') return { SpineAPIError, spineClient: { containerLogs: async (container: string, lines: number) => {
      asked.push(`log ${container} ${lines}`);
      return more.log?.() ?? { text: 'started\n' };
    } } };
    throw new Error(`Unexpected ${name}`);
  });
  return { module: loaded, asked };
}

test('only a container the box has is asked about', async () => {
  const { module, asked } = reader([entry('app-photos'), entry('try', { project: 'somebody', kind: 'unknown' })]);
  for (const [project, name] of [['default', 'gone'], ['other', 'app-photos'], ['default', '../certificates'], ['default', 'app-photos/exec'], ['default', 'app-photos?recursion=1'], ['..', '..']]) {
    assert.equal(await module.readContainer(project, name), null, `${project}/${name}`);
    assert.equal(await module.readContainerLog(project, name), null, `log of ${project}/${name}`);
  }
  assert.deepEqual(asked, []);
  const told = await module.readContainer('default', 'app-photos');
  assert.ok(!JSON.stringify(told).includes(MARK));
  assert.equal(told.disks[1].bytes, 4_000);
  assert.ok(asked.every((path) => /^\/1\.0\/(instances\/app-photos(\/state|\/snapshots)?\?|storage-pools\/default\/volumes\/custom\/ye-photos-main-data\/snapshots\?)/.test(path)), asked.join('\n'));
  await module.readContainer('somebody', 'try');
  assert.ok(asked.includes('/1.0/instances/try?project=somebody'));
});

test('a container its app\'s record names and the box doesn\'t have is told without asking for it', async () => {
  const { module, asked } = reader([entry('app-photos', { state: 'missing', trouble: { code: 'missing', since: null } })]);
  const told = await module.readContainer('default', 'app-photos');
  assert.equal(told.container.trouble.code, 'missing');
  assert.deepEqual([told.addresses, told.disks, asked], [[], [], []]);
});

test('a log is plain text', async () => {
  const raw = '\u001b[32mINFO\u001b[0m <b>hi</b> <script>alert(1)</script>\r\n10%\r50%\r100%\n\u001b]0;title\u0007tab\there\u0000\u202eabc\n';
  const { module, asked } = reader([entry('app-photos')], { log: () => ({ text: raw }) });
  const log = await module.readContainerLog('default', 'app-photos');
  assert.equal(log.text, 'INFO <b>hi</b> <script>alert(1)</script>\n100%\ntab\thereabc\n');
  assert.equal(log.available, true);
  assert.deepEqual(asked, ['log app-photos 500']);
});

test('no log, an older Spine, and a container that goes away while it is asked', async () => {
  const none = reader([entry('app-photos')], { log: () => ({ text: '', reason: 'no-log' }) });
  assert.deepEqual(await none.module.readContainerLog('default', 'app-photos'), { schema: 'youeye.container-log.v1', available: true, text: '', reason: 'no-log' });
  const missing = () => { throw new SpineAPIError('not found', 404); };
  assert.equal((await reader([entry('app-photos')], { log: missing }).module.readContainerLog('default', 'app-photos')).available, false);
  assert.equal(await reader([entry('app-photos')], { log: missing, gone: () => true }).module.readContainerLog('default', 'app-photos'), null);
  await assert.rejects(reader([entry('app-photos')], { log: () => { throw new SpineAPIError('busy', 500); } }).module.readContainerLog('default', 'app-photos'));
  // Somebody's own container, in a project of its own: YouEye doesn't look into it.
  const own = reader([entry('try', { project: 'somebody', kind: 'unknown' })]);
  assert.equal((await own.module.readContainerLog('somebody', 'try')).reason, 'no-log');
  assert.deepEqual(own.asked, []);
});

// ─── The routes ─────────────────────────────────────────────────────────────

const json = (body: unknown, init?: { status?: number }) => new Response(JSON.stringify(body), { status: init?.status ?? 200 });
function route(file: string, admin: boolean, modules: Record<string, unknown>) {
  return loadSource(file, (name) => {
    if (name === 'next/server') return { NextResponse: { json } };
    if (name === '@/lib/auth/rbac') return { requireAdmin: async () => (admin ? {} : { error: json({ error: 'forbidden' }, { status: 403 }) }) };
    if (name === '@/lib/usage/types') return { USAGE_RANGES: ['day', 'month', 'year'] };
    if (modules[name]) return modules[name];
    throw new Error(`Unexpected ${name}`);
  });
}
const params = { params: Promise.resolve({ project: 'default', name: 'app-photos' }) };
const asked = (query = '') => ({ nextUrl: new URL(`https://settings.box.example/api/usage${query}`) });

test('every route is for admins, and says what it could not read', async (t) => {
  t.mock.method(console, 'error', () => {});
  const never = async () => { throw new Error('must not be read'); };
  const files = { list: 'app/api/containers/route.ts', one: 'app/api/containers/[project]/[name]/route.ts', log: 'app/api/containers/[project]/[name]/log/route.ts', usage: 'app/api/usage/route.ts' };
  const read = (what: () => Promise<unknown>) => ({ '@/lib/containers/read': { readInventory: what }, '@/lib/containers/read-details': { readContainer: what, readContainerLog: what }, '@/lib/usage/read': { readUsage: what } });
  for (const file of Object.values(files)) {
    let reads = 0;
    const member = await route(file, false, read(async () => { reads += 1; })).GET(asked(), params);
    assert.deepEqual([file, member.status, reads], [file, 403, 0]);
    assert.equal((await route(file, true, read(never)).GET(asked(), params)).status, 503, file);
  }
  for (const file of [files.one, files.log]) assert.equal((await route(file, true, read(async () => null)).GET(asked(), params)).status, 404, file);
  for (const range of ['?range=week', '?range=', '?range=__proto__']) assert.equal((await route(files.usage, true, read(never)).GET(asked(range), params)).status, 400, range);
  const calls: unknown[][] = [];
  const usage = route(files.usage, true, { '@/lib/usage/read': { readUsage: async (...args: unknown[]) => { calls.push(args); return { available: false }; } } });
  assert.deepEqual(await (await usage.GET(asked(), params)).json(), { available: false });
  await usage.GET(asked('?range=month&app=photos'), params);
  assert.deepEqual(calls, [[undefined, undefined], ['month', 'photos']]);
});
