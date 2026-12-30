/**
 * Where each Home and shared folder is (src/lib/storage-places.ts), read together with a stand-in Incus: one on a
 * second storage location is found there; one whose location is gone stays known and is never made again; the record
 * is made again from the volumes without losing what can't be read.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

import * as constants from '../src/lib/drive/constants';
import * as homeUid from '../src/lib/drive/home-uid';
import * as places from '../src/lib/storage-places';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const nodeRequire = createRequire(import.meta.url);

function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:')) return nodeRequire(name);
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}

const ANNA = '10000000-0000-4000-8000-000000000001';
const BEN = '10000000-0000-4000-8000-000000000002';
type Volume = { name: string; type: string; content_type: string; description?: string; config: Record<string, string>; used_by: string[] };
type Pool = { app: boolean; readable: boolean; volumes: Map<string, Volume> };

const homeVolume = (person: string, uid: number, username: string): Volume => ({ name: `ye-home-${person}`, type: 'custom', content_type: 'filesystem',
  used_by: [], config: { 'user.youeye.kind': 'home', 'user.youeye.person': person, 'user.youeye.username': username, 'user.youeye.drive_uid': String(uid) } });
const sharedVolume = (group: string): Volume => ({ name: `ye-shared-${group}`, type: 'custom', content_type: 'filesystem', used_by: [],
  config: { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': group } });

async function box(t: test.TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'storage-places-'));
  const file = path.join(dir, 'storage-places.json');
  process.env.YOUEYE_STORAGE_PLACES_PATH = file;
  t.after(() => { delete process.env.YOUEYE_STORAGE_PLACES_PATH; return rm(dir, { recursive: true, force: true }); });
  const pools = new Map<string, Pool>([
    ['default', { app: false, readable: true, volumes: new Map() }],
    ['usb', { app: true, readable: true, volumes: new Map() }],
  ]);
  const requests: string[] = [];
  const missing = { type: 'error', error_code: 404, error: 'not found' };
  const ok = (metadata: unknown) => ({ type: 'sync', metadata });
  const incusRequest = async (method: string, url: string, body?: any) => {
    if (method !== 'GET') requests.push(`${method} ${url}`);
    const [where] = url.split('?');
    const describe = (name: string) => ({ name, driver: 'dir', status: pools.get(name)!.readable ? 'Created' : 'Unavailable',
      config: pools.get(name)!.app ? { 'user.youeye.app_storage': 'true' } : {} });
    if (where === '/1.0/storage-pools') return ok([...pools.keys()].map(describe));
    const match = /^\/1\.0\/storage-pools\/([^/]+)(?:\/(.*))?$/.exec(where);
    const pool = match && pools.get(match[1]);
    if (!pool) return missing;
    if (!match[2]) return ok(describe(match[1]));
    if (!pool.readable) return { type: 'error', error_code: 500, error: 'the pool is not available' };
    if (match[2] === 'resources') return ok({ space: { total: 100, used: 1 }, inodes: {} });
    if (match[2] === 'volumes/custom' && method === 'GET') return ok([...pool.volumes.values()]);
    if (match[2] === 'volumes/custom') {
      pool.volumes.set(body.name, { used_by: [], ...body });
      return ok({});
    }
    const [, name, tail] = /^volumes\/custom\/([^/]+)(\/state)?$/.exec(match[2]) ?? [];
    const volume = name && pool.volumes.get(name);
    if (!volume) return missing;
    if (tail) return ok({ usage: { used: 7 } });
    if (method === 'DELETE') { pool.volumes.delete(name); return ok({}); }
    if (method === 'PATCH') { Object.assign(volume.config, body.config); volume.description = body.description ?? ''; return ok({}); }
    return ok(volume);
  };
  const operations = { waitForIncusOperation: async () => {} };
  const storage = load('src/lib/market/storage.ts', { '../incus/server': { incusRequest }, '../incus/operations': operations,
    './update-admission': { withAppLifecycle: (_app: string, work: () => unknown) => work() }, '../storage-places': places,
    // Three of the seven bytes Incus counts are older versions.
    '../drive/versions': { snapshotBytes: async () => new Map([['usb/ye-shared-media', 3]]) } });
  const homes = load('src/lib/drive/homes.ts', { '@/lib/incus/server': { incusRequest }, '@/lib/incus/operations': operations,
    '@/lib/storage-places': places, '@/lib/market/storage': storage, './constants': constants, './home-uid': homeUid,
    './versions': { releaseDriveVersions: async () => true } });
  const disks = load('src/lib/drive/time-machine.ts', { '@/lib/incus/server': { incusRequest }, '@/lib/incus/operations': operations,
    '@/lib/storage-places': places, '@/lib/market/storage': storage, './constants': constants, './homes': homes });
  const record = async () => JSON.parse(await readFile(file, 'utf8'));
  return { pools, requests, storage, homes, disks, record, file };
}

const anna = { id: ANNA, username: 'anna' };

test('a Home and a shared folder on a second storage location are listed there, and recorded', async t => {
  const f = await box(t);
  f.pools.get('usb')!.volumes.set(`ye-home-${ANNA}`, homeVolume(ANNA, 20000, 'anna'));
  f.pools.get('usb')!.volumes.set('ye-shared-media', sharedVolume('media'));
  f.pools.get('default')!.volumes.set(`ye-home-${BEN}`, homeVolume(BEN, 20001, 'ben'));
  const listed = await f.homes.listHomes();
  assert.deepEqual(listed.map((home: any) => [home.username, home.pool, home.available]), [['anna', 'usb', undefined], ['ben', 'default', undefined]]);
  assert.deepEqual((await f.storage.listSharedFolderVolumes()).map((folder: any) => [folder.group, folder.pool, folder.available, folder.sizeBytes]), [['media', 'usb', undefined, 4]],
    'its size is without its older versions');
  assert.deepEqual((await f.storage.listSharedFolderVolumes({ sizes: false })).map((folder: any) => [folder.group, folder.pool, folder.sizeBytes]), [['media', 'usb', null]],
    'and is left unread on request');
  assert.deepEqual(await f.record(), { schema: 'youeye.storage-places.v1',
    homes: { [ANNA]: { volume: `ye-home-${ANNA}`, pool: 'usb', uid: 20000, username: 'anna' },
      [BEN]: { volume: `ye-home-${BEN}`, pool: 'default', uid: 20001, username: 'ben' } },
    spaces: { media: { volume: 'ye-shared-media', pool: 'usb' } } });
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  // Its limit is set, and it is deleted, where it is.
  await f.homes.setHomeLimit(ANNA, 2 * 1024 ** 3);
  assert.match(f.pools.get('usb')!.volumes.get(`ye-home-${ANNA}`)!.description ?? '', /^YouEye Home of /, 'Incus clears a description left out');
  await f.homes.deleteHome(ANNA);
  assert.deepEqual(f.requests, [`PATCH /1.0/storage-pools/usb/volumes/custom/ye-home-${ANNA}`, `DELETE /1.0/storage-pools/usb/volumes/custom/ye-home-${ANNA}`]);
  assert.deepEqual(Object.keys((await f.record()).homes), [BEN], 'a deleted Home leaves the record');
});

test('its location gone (unplugged, or not listed by Incus at all): known and away, never made again, changed or deleted', async t => {
  for (const gone of ['unreadable', 'unlisted'] as const) {
    const f = await box(t);
    f.pools.get('usb')!.volumes.set(`ye-home-${ANNA}`, homeVolume(ANNA, 20000, 'anna'));
    f.pools.get('usb')!.volumes.set('ye-shared-media', sharedVolume('media'));
    await f.homes.listHomes();
    await f.storage.listSharedFolderVolumes();
    const before = await f.record();
    if (gone === 'unlisted') f.pools.delete('usb');
    else f.pools.get('usb')!.readable = false;

    const [home] = await f.homes.listHomes();
    assert.deepEqual([home.person, home.uid, home.pool, home.available], [ANNA, 20000, 'usb', false], gone);
    assert.equal(f.homes.nextHomeUid([home]), 20001, 'its uid stays taken');
    assert.equal(await f.homes.homeUsage(home), null);
    const refused = /The Home of anna is on storage that isn't connected/;
    await assert.rejects(f.homes.createHome(anna, 20000, null), refused);
    await assert.rejects(f.homes.deleteHome(ANNA), refused);
    await assert.rejects(f.homes.setHomeLimit(ANNA, null), refused);

    const [folder] = await f.storage.listSharedFolderVolumes();
    assert.deepEqual([folder.group, folder.pool, folder.sizeBytes, folder.available], ['media', 'usb', null, false], gone);
    assert.deepEqual(f.requests, [], 'nothing was made, changed or deleted');
    assert.deepEqual(await f.record(), before);
  }
});

test('a Time Machine disk is made beside its Home, and one whose location is gone is never made again', async t => {
  const f = await box(t);
  f.pools.get('usb')!.volumes.set(`ye-home-${ANNA}`, homeVolume(ANNA, 20000, 'anna'));
  const [home] = await f.homes.listHomes();
  const made = await f.disks.ensureBackupDisk(home, 500e9);
  const volume = f.pools.get('usb')!.volumes.get(`ye-timemachine-${ANNA}`)!;
  assert.deepEqual([made.pool, made.uid, made.username, made.limit, made.deleteWithPerson], ['usb', 20000, 'anna', 500e9, false]);
  assert.equal(volume.config['user.youeye.backup'], 'false');
  assert.equal(volume.config['initial.mode'], '0700');
  assert.deepEqual((await f.record()).time_machine, { [ANNA]: { volume: `ye-timemachine-${ANNA}`, pool: 'usb', uid: 20000, username: 'anna' } });
  // Another limit, and the mark of a removal, keep its description.
  await f.disks.ensureBackupDisk(home, 800e9, (await f.disks.listBackupDisks())[0]);
  await f.disks.setBackupDiskDeleteWithPerson((await f.disks.listBackupDisks())[0], true);
  assert.deepEqual((await f.disks.listBackupDisks()).map((disk: any) => [disk.limit, disk.deleteWithPerson]), [[800e9, true]]);
  assert.equal(volume.description, 'YouEye Time Machine disk of anna');
  await f.disks.setBackupDiskDeleteWithPerson(made, false);
  assert.deepEqual((await f.homes.listHomes()).length, 1, 'a Time Machine disk is no Home');

  const asked = f.requests.length;
  for (const gone of ['unreadable', 'unlisted'] as const) {
    if (gone === 'unlisted') f.pools.delete('usb');
    else f.pools.get('usb')!.readable = false;
    const [away] = await f.disks.listBackupDisks();
    assert.deepEqual([away.person, away.uid, away.pool, away.available], [ANNA, 20000, 'usb', false], gone);
    assert.equal(await f.disks.backupUsage(away), null);
    await assert.rejects(f.disks.ensureBackupDisk({ ...home, pool: 'default' }, 500e9, away), /isn't connected/);
    await assert.rejects(f.disks.ensureBackupDisk({ ...home, pool: 'default' }, 500e9), /isn't connected/, 'a look that missed it makes no second one');
    await assert.rejects(f.disks.deleteBackupDisk(away), /isn't connected/);
  }
  assert.equal(f.requests.length, asked, 'nothing was made, changed or deleted');
});

test('a Time Machine disk is deleted only while nothing mounts it, and leaves the record', async t => {
  const f = await box(t);
  f.pools.get('default')!.volumes.set(`ye-home-${BEN}`, homeVolume(BEN, 20001, 'ben'));
  const [home] = await f.homes.listHomes();
  const disk = await f.disks.ensureBackupDisk(home, 500e9);
  const volume = f.pools.get('default')!.volumes.get(disk.name)!;
  volume.used_by = ['/1.0/instances/youeye-drive'];
  await assert.rejects(f.disks.deleteBackupDisk(disk), /in use/);
  volume.used_by = [];
  await f.disks.deleteBackupDisk(disk);
  assert.deepEqual(await f.disks.listBackupDisks(), []);
  assert.equal((await f.record()).time_machine, undefined);
});

test('a volume that moved to another location is followed; with two, the recorded one counts', async t => {
  const f = await box(t);
  f.pools.get('usb')!.volumes.set(`ye-home-${ANNA}`, homeVolume(ANNA, 20000, 'anna'));
  await f.homes.listHomes();
  f.pools.get('default')!.volumes.set(`ye-home-${ANNA}`, homeVolume(ANNA, 20000, 'anna'));
  assert.deepEqual((await f.homes.listHomes()).map((home: any) => home.pool), ['usb']);
  f.pools.get('usb')!.volumes.clear();
  assert.deepEqual((await f.homes.listHomes()).map((home: any) => home.pool), ['default']);
  assert.equal((await f.record()).homes[ANNA].pool, 'default');
  // Found elsewhere while the recorded location is away: used, and the record still says where the other one is.
  f.pools.get('usb')!.volumes.set(`ye-home-${BEN}`, homeVolume(BEN, 20001, 'ben'));
  await f.homes.listHomes();
  f.pools.get('usb')!.readable = false;
  f.pools.get('default')!.volumes.set(`ye-home-${BEN}`, homeVolume(BEN, 20001, 'ben'));
  assert.equal((await f.homes.listHomes()).find((home: any) => home.person === BEN).pool, 'default');
  assert.equal((await f.record()).homes[BEN].pool, 'usb');
});

test('a Home whose volume is gone from a location that can be read is gone: a new one may be made', async t => {
  const f = await box(t);
  f.pools.get('default')!.volumes.set(`ye-home-${ANNA}`, homeVolume(ANNA, 20000, 'anna'));
  await f.homes.listHomes();
  f.pools.get('default')!.volumes.clear();
  assert.deepEqual(await f.homes.listHomes(), []);
  const made = await f.homes.createHome(anna, 20000, null);
  assert.equal(made.pool, 'default');
});

test('a record that can\'t be read is made again only when every location can be', async t => {
  const f = await box(t);
  t.mock.method(console, 'warn', () => {});
  f.pools.get('default')!.volumes.set(`ye-home-${BEN}`, homeVolume(BEN, 20001, 'ben'));
  f.pools.get('usb')!.volumes.set(`ye-home-${ANNA}`, homeVolume(ANNA, 20000, 'anna'));
  await writeFile(f.file, '{"schema":"youeye.storage-pl');
  f.pools.get('usb')!.readable = false;
  // Anna's Home can't be known of: nothing says it is there, so nothing is made, and the file is left as it is.
  assert.deepEqual((await f.homes.listHomes()).map((home: any) => home.username), ['ben']);
  assert.equal(await places.storagePlacesKnown(), false);
  await assert.rejects(f.homes.createHome(anna, 20000, null), places.StoragePlacesUnreadableError);
  assert.equal(await readFile(f.file, 'utf8'), '{"schema":"youeye.storage-pl');
  f.pools.get('usb')!.readable = true;
  assert.equal((await f.homes.listHomes()).length, 2);
  assert.deepEqual(Object.keys((await f.record()).homes), [ANNA, BEN]);
  assert.equal(await places.storagePlacesKnown(), true);
});

test('a look that began before something was made or deleted says nothing of it', async t => {
  await box(t);
  const changes = places.storagePlacesChanges();
  await places.rememberSpace('media', { volume: 'ye-shared-media', pool: 'usb' });
  await places.forgetSpacePlace('media', 'default');
  assert.equal((await places.readStoragePlaces()).spaces.media.pool, 'usb', 'only the place it was deleted from is forgotten');
  await places.forgetSpacePlace('media', 'usb');
  const found = { spaces: { media: [{ volume: 'ye-shared-media', pool: 'usb' }] } };
  const look = { readable: new Set(['default', 'usb']), complete: async () => true };
  assert.deepEqual((await places.noteFoundPlaces(found, { ...look, changes }))?.spaces, {}, 'the old look does not bring it back');
  assert.deepEqual(Object.keys((await places.noteFoundPlaces(found, { ...look, changes: places.storagePlacesChanges() }))!.spaces), ['media']);
});

test('a record with an entry that says nothing usable is unreadable, not a record without it', () => {
  const good = { schema: 'youeye.storage-places.v1', homes: {}, spaces: { media: { volume: 'ye-shared-media', pool: 'usb' } } };
  assert.deepEqual(places.parseStoragePlaces(JSON.stringify(good)), { ...good, time_machine: {} });
  for (const bad of ['', 'null', '[]', JSON.stringify({ ...good, schema: 'youeye.storage-places.v2' }), JSON.stringify({ ...good, homes: [] }), JSON.stringify({ ...good, time_machine: { [ANNA]: { volume: 'v' } } }),
    JSON.stringify({ ...good, homes: { [ANNA]: { volume: 'v', pool: 'usb', uid: 0, username: 'anna' } } }),
    JSON.stringify({ ...good, spaces: { media: { volume: 'ye-shared-media', pool: '../usb' } } })]) {
    assert.throws(() => places.parseStoragePlaces(bad), places.StoragePlacesUnreadableError, bad);
  }
});

test('a restore refuses what belongs on storage that isn\'t connected, and only that', async t => {
  const f = await box(t);
  const { assertStorageConnected } = load('src/lib/backup/storage-connected.ts', { '@/lib/market/storage': f.storage });
  const own = { pool: 'usb', name: 'ye-memos-main-data' };
  const media = (pool: string) => ({ pool, name: 'ye-shared-media', sharedGroup: 'media' });
  f.pools.get('usb')!.volumes.set('ye-shared-media', sharedVolume('media'));
  await f.storage.listSharedFolderVolumes();
  await assertStorageConnected('memos', [own, media('usb')]);
  f.pools.get('usb')!.readable = false;
  await assert.rejects(assertStorageConnected('memos', [own]), /^Error: memos is on storage that isn't connected; connect it first$/);
  // The folder counts where the box has it, also when the backup had it on internal storage.
  await assert.rejects(assertStorageConnected('jellyfin', [media('default')]), /^Error: The shared folder media is on storage that isn't connected; connect it first$/);
  // A folder nobody knows of may be on the drive that is away: refused, as an install would.
  await assert.rejects(assertStorageConnected('calibre', [{ pool: 'default', name: 'ye-shared-books', sharedGroup: 'books' }]), f.storage.SharedFolderUnavailableError);
  // Data on internal storage, or on a location this box never had (another box's backup), comes back.
  await assertStorageConnected('notes', [{ pool: 'default', name: 'ye-notes-main-data' }, { pool: 'tank', name: 'ye-notes-main-files' }]);
  await assertStorageConnected('notes', undefined);
  f.pools.get('usb')!.readable = true;
  await assertStorageConnected('jellyfin', [own, media('default')]);
});

test('kept data that knew a shared folder on another location follows it there, and its archived copy stays out', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'kept-data-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'incus'));
  const kept = () => ({ appId: 'jellyfin', databaseMode: 'none',
    retainedRoots: { roots: [{ retainedName: 'ye-retained-1', pool: 'default' }] },
    storageVolumes: [{ pool: 'tank', name: 'ye-shared-media', sharedGroup: 'media' }, { pool: 'tank', name: 'ye-jellyfin-main-config' }] });
  await writeFile(path.join(dir, 'incus', 'recovery.json'), JSON.stringify({ schema: 'youeye.backup.incus.v1',
    runtimes: [{ name: 'ye-retained-1', type: 'lxd' }],
    volumes: [{ pool: 'tank', name: 'ye-shared-media' }, { pool: 'tank', name: 'ye-jellyfin-main-config' }] }));
  const run = async (folders: Array<{ group: string; pool: string }>) => {
    const asked: unknown[][] = [];
    const saved: any[] = [];
    const retained = load('src/lib/backup/retained-apps.ts', {
      '@/lib/market/metadata': { saveRetainedInstallMetadata: async (metadata: unknown) => { saved.push(metadata); } },
      '@/lib/admission/retained-data': { verifyRetainedAuthority: async () => {}, verifyRetainedAppData: async () => {}, retainedBinding: () => ({}) },
      '@/lib/admission/retained-runtime': { runtimeExists: async () => false, verifyRetainedRuntime: async () => {} },
      '@/lib/admission/lookups': { retainedPolicyApps: async () => ['jellyfin'] },
      '@/lib/market/storage': { listStorageLocations: async () => [{ id: 'default' }, { id: 'usb' }], listSharedFolderVolumes: async () => folders },
      './storage-connected': { assertStorageConnected: async () => {} }, '../market/removal-inventory': {}, './postgres': {}, '@/lib/market/kept-source': {},
      '@/lib/spine/client': { spineClient: { importIncusInstance: async () => {}, prepareIncusRecovery: async (...args: unknown[]) => {
        asked.push(args.slice(1));
        return { status: 'prepared', runtimes: [{ name: 'ye-retained-1', type: 'lxd', archive_path: 'x' }] };
      } } },
    });
    await retained.restoreRetainedApps(dir, [kept()]);
    return { asked, pools: saved[0].storageVolumes.map((volume: any) => volume.pool) };
  };
  assert.deepEqual(await run([{ group: 'media', pool: 'usb' }]),
    { asked: [[{ tank: 'default' }, [{ pool: 'tank', name: 'ye-shared-media' }]]], pools: ['usb', 'default'] });
  // Where the restore puts it anyway, or a box without the folder: as before.
  assert.deepEqual(await run([{ group: 'media', pool: 'default' }]), { asked: [[{ tank: 'default' }]], pools: ['default', 'default'] });
  assert.deepEqual(await run([]), { asked: [[{ tank: 'default' }]], pools: ['default', 'default'] });
});
