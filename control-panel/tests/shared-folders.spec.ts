import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as storagePlaces from '../src/lib/storage-places';
import * as householdFolders from '../src/lib/market/household-folders';
import { buildDriveConfig, lostFolders } from '../src/lib/drive/config';
import { withoutLibraryFolders } from '../src/lib/drive/service';
import { emptyDriveSettings, type DriveSettings } from '../src/lib/drive/settings';
import { withRealOperations } from './fixtures/update-provider-harness';

// A shared folder belongs to the household: it is listed with what uses it and deleted only when nothing does (no
// installed app, no kept data of a removed app, no install running, no unfinished update), with its files, read
// back as gone. Its share identity stays, so a later install makes a new empty folder under it. A delete holds the
// backup operation lock (so no backup set copies the folder and no restore puts it back meanwhile), then the app
// inventory (so no install or removal starts using it).
const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const nodeRequire = createRequire(import.meta.url);

function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)(withRealOperations((name: string): any => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:')) return nodeRequire(name);
    // Where Homes and shared folders are; no record on this machine unless a test makes one.
    if (/(^|\/)storage-places$/.test(name)) return storagePlaces;
    throw new Error(`Unexpected import: ${name}`);
  }), exports);
  return exports;
}

const app = (appId: string, groups: string[]) => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}` }],
  storageVolumes: groups.map(group => ({ pool: 'default', name: `ye-shared-${group}`, sharedGroup: group, containerName: `app-${appId}` })) });

function world(options: { installed?: unknown[]; retained?: unknown[]; consumers?: Record<string, string[]>; installing?: string[];
  reserved?: boolean; volumes?: Array<Record<string, unknown>>; backupRunning?: boolean; updating?: string[]; driveBusy?: boolean; record?: householdFolders.HouseholdRecord;
  limits?: DriveSettings['folders'] } = {}) {
  const settings = { current: { ...emptyDriveSettings(), folders: options.limits ?? {} } };
  const forgotten: string[] = [];
  const record = { current: options.record ?? householdFolders.emptyHouseholdRecord() };
  const sql: string[] = [];
  const deleted: string[] = [];
  const locks: string[] = [];
  const volumes = options.volumes ?? [
    { group: 'media', pool: 'default', name: 'ye-shared-media', usedBy: [], sizeBytes: 1024 },
    { group: 'books', pool: 'default', name: 'ye-shared-books', usedBy: [], sizeBytes: 0 },
  ];
  const folders = load('src/lib/market/shared-folders.ts', {
    './install-tracker': { getAllActiveInstalls: () => (options.installing ?? []).map(appId => ({ appId })) },
    './metadata': { listInstalledApps: async () => options.installed ?? [], listRetainedApps: async () => options.retained ?? [] },
    './storage': {
      listSharedFolderVolumes: async () => volumes,
      deleteSharedFolderVolume: async (pool: string, group: string) => { deleted.push(`${pool}/${group}`); },
      sharedVolumeName: (group: string) => {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(group)) throw new Error('Storage group is invalid');
        return `ye-shared-${group}`;
      },
    },
    '@/lib/backup/platform-backup': {
      withRestoreLock: async (work: () => unknown) => {
        if (options.backupRunning) throw Object.assign(new Error('App update executor lock is busy'), { name: 'AppUpdateExecutorLockBusyError' });
        locks.push('operation');
        try { return await work(); } finally { locks.push('operation released'); }
      },
    },
    './update-admission': {
      withAppInventory: (work: () => unknown) => { locks.push('inventory'); return work(); },
      appUpdateJournalStore: () => ({
        withAdmission: (work: () => unknown) => work(),
        isReserved: (resource: { kind: string; name: string }) => resource.kind === 'app'
          ? (options.updating ?? []).includes(resource.name) : options.reserved === true,
      }),
    },
    './update-executor-lock': { isAppUpdateExecutorLockBusy: (error: unknown) => error instanceof Error && error.name === 'AppUpdateExecutorLockBusyError' },
    './household-folders': { ...householdFolders,
      readHouseholdRecord: async () => record.current,
      updateHouseholdRecord: async (change: (current: unknown) => any) => { record.current = change(record.current) ?? record.current; return record.current; } },
    '@/lib/drive/constants': { DRIVE_CONTAINER: 'youeye-drive' },
    '@/lib/drive/folders': {
      // Drive lets go of the folder (its share, its mount) before the volume is deleted.
      withoutDriveSharedFolder: async (group: string, work: () => unknown) => {
        if (options.driveBusy) throw Object.assign(new Error('Drive is being updated; try again in a few minutes'), { name: 'DriveBusyError' });
        locks.push(`drive lets go of ${group}`);
        return work();
      },
    },
    '@/lib/drive/service': {
      forgetLibraryFolders: async (ids: string[]) => {
        settings.current = withoutLibraryFolders(settings.current, ids) ?? settings.current;
        forgotten.push(`${ids.join(',')} while recorded: ${ids.every(id => id in record.current.folders)}`);
      },
    },
    '@/lib/admission/lookups': {
      // YouEye ID's read of the apps that count a share (an internal API operation).
      shareConsumers: async (group: string) => { sql.push(`shareConsumers ${group}`); return options.consumers?.[group] ?? []; },
    },
  });
  return { folders, sql, deleted, locks, record, settings, forgotten };
}

test('each shared folder is listed with its apps, the kept data that counts it and foreign mounts (Drive\'s is not one)', async () => {
  const { folders } = world({
    installed: [app('jellyfin', ['media']), app('qbittorrent', ['media'])],
    retained: [app('calibre', ['books'])],
    consumers: { media: ['jellyfin', 'qbittorrent'], books: ['readarr'] },
    volumes: [
      { group: 'media', pool: 'default', name: 'ye-shared-media', usedBy: ['app-jellyfin', 'app-qbittorrent', 'app-stray', 'youeye-drive'], sizeBytes: 1024 },
      { group: 'books', pool: 'default', name: 'ye-shared-books', usedBy: [], sizeBytes: null },
    ],
  });
  assert.equal(JSON.stringify(await folders.listSharedFolders()), JSON.stringify([
    { name: 'media', pool: 'default', volume: 'ye-shared-media', sizeBytes: 1024, apps: ['jellyfin', 'qbittorrent'], keptBy: [], mountedBy: ['app-stray'] },
    { name: 'books', pool: 'default', volume: 'ye-shared-books', sizeBytes: null, apps: [], keptBy: ['calibre', 'readarr'], mountedBy: [] },
  ]));
});

test('a space of the household folders is listed by its names with its folders, and its delete forgets them', async () => {
  const names = (en: string) => ({ en, ru: `${en} (ru)`, es: en, de: en, fr: en });
  const folder = (space: string, at: string, en: string) => ({ space, at, names: names(en), icon: 'folder', firstSeen: '', firstApp: 'jellyfin' });
  const record = { ...householdFolders.emptyHouseholdRecord(),
    spaces: { media: { names: names('Media'), firstSeen: '' }, personal: { names: names('Personal'), private: true as const, firstSeen: '' } },
    folders: { movies: folder('media', 'media/movies', 'Movies'), tv: folder('media', 'media/tv', 'TV shows'), photos: folder('personal', 'photos', 'Photos') } };
  const w = world({ record });
  const listed = await w.folders.listSharedFolders();
  assert.equal(JSON.stringify(listed[0].space), JSON.stringify({ names: names('Media'),
    folders: [{ kind: 'movies', names: names('Movies') }, { kind: 'tv', names: names('TV shows') }] }));
  assert.equal('space' in listed[1], false, 'books is a plain shared folder');
  await w.folders.deleteUnusedSharedFolder('media');
  assert.deepEqual(Object.keys(w.record.current.spaces), ['personal']);
  assert.deepEqual(Object.keys(w.record.current.folders), ['photos']);
});

test('a deleted space takes who could see its folders along: the box\'s other shared folders stay everyone\'s', async () => {
  const anna = '10000000-0000-4000-8000-000000000001', ben = '10000000-0000-4000-8000-000000000002';
  const names = { en: 'Personal', ru: 'Personal', es: 'Personal', de: 'Personal', fr: 'Personal' };
  const w = world({
    record: { ...householdFolders.emptyHouseholdRecord(), spaces: { personal: { names, private: true, firstSeen: '' } },
      folders: { photos: { space: 'personal', at: 'photos', names, icon: 'image', firstSeen: '', firstApp: 'immich' } } },
    limits: { photos: { members: [anna] }, music: { level: 'view' } },
    volumes: [{ group: 'media', pool: 'default', name: 'ye-shared-media', usedBy: [], sizeBytes: 0 },
      { group: 'personal', pool: 'default', name: 'ye-shared-personal', usedBy: [], sizeBytes: 0 }],
  });
  await w.folders.deleteUnusedSharedFolder('personal');
  assert.deepEqual(w.settings.current.folders, { music: { level: 'view' } }, 'only what was in the space');
  // Before the record, so a stop in between never looks like a damaged one.
  assert.deepEqual(w.forgotten, ['photos while recorded: true']);
  // Media has no recorded folder: it is served to everyone all the same, once nothing set is without its record.
  w.settings.current.folders = withoutLibraryFolders(w.settings.current, ['music'])!.folders;
  assert.deepEqual(lostFolders(w.record.current, w.settings.current), []);
  const person = (id: string, username: string) => ({ id, username, name: username, is_active: true, removed_at: null });
  const config = buildDriveConfig({ people: [person(anna, 'anna'), person(ben, 'ben')],
    homes: [{ person: anna, uid: 20000, pool: 'default' }, { person: ben, uid: 20001, pool: 'default' }], mountedHomes: new Set([anna, ben]),
    mountedShared: ['media'], folders: [{ group: 'media', pool: 'default' }], settings: w.settings.current, apps: [], household: w.record.current });
  assert.deepEqual(config.shared[0].members, [anna, ben]);
});

test('a folder in use is never deleted, and the refusal says why', async () => {
  const refused = async (options: Parameters<typeof world>[0], name: string, pattern: RegExp, status = 409) => {
    const { folders, deleted } = world(options);
    await assert.rejects(folders.deleteUnusedSharedFolder(name), (error: Error & { status?: number }) => {
      assert.ok(folders.isSharedFolderRefused(error), String(error));
      assert.match(error.message, pattern);
      assert.equal(error.status, status);
      return true;
    });
    assert.deepEqual(deleted, []);
  };
  await refused({ installed: [app('jellyfin', ['media'])] }, 'media', /media is used by jellyfin; remove that app first/);
  await refused({ consumers: { media: ['qbittorrent'] } }, 'media', /counted by the kept data of qbittorrent; delete that kept data first/);
  await refused({ retained: [app('qbittorrent', ['media'])] }, 'media', /kept data of qbittorrent/);
  await refused({ installing: ['qbittorrent'] }, 'media', /An install is running \(qbittorrent\)/);
  await refused({ reserved: true }, 'media', /held by an unfinished app update/);
  // An update may be about to mount it (an update may add a shared folder): none is deleted while one is open.
  await refused({ installed: [app('audiobookshelf', [])], updating: ['audiobookshelf'] }, 'media',
    /An app update is running \(audiobookshelf\)/);
  await refused({ volumes: [{ group: 'media', pool: 'default', name: 'ye-shared-media', usedBy: ['app-stray'], sizeBytes: 1 }] }, 'media', /mounted by app-stray/);
  await refused({ volumes: [
    { group: 'media', pool: 'default', name: 'ye-shared-media', usedBy: [], sizeBytes: 1 },
    { group: 'media', pool: 'usb', name: 'ye-shared-media', usedBy: [], sizeBytes: 1 },
  ] }, 'media', /more than one storage location/);
  await refused({}, 'photos', /photos was not found/, 404);
  await refused({}, '../media', /invalid/, 400);
});

test('an unused folder is deleted, and its share identity stays for a later install', async () => {
  const { folders, deleted, sql } = world({ installed: [app('jellyfin', ['books'])] });
  assert.equal(JSON.stringify(await folders.deleteUnusedSharedFolder('media')), JSON.stringify({ name: 'media', sizeBytes: 1024 }));
  assert.deepEqual(deleted, ['default/media']);
  // Only reads: the admission_shares row is never marked deleted (a deleted share can't be made again, so an install
  // of qBittorrent afterwards binds a new empty ye-shared-media to the same share).
  assert.ok(sql.length > 0 && sql.every(call => call.startsWith('shareConsumers ')), sql.join('\n'));
  const lookups = readFileSync(path.join(root, 'src/lib/admission/lookups.ts'), 'utf8');
  const consumers = lookups.slice(lookups.indexOf('async function shareConsumersHere'), lookups.indexOf('/** An app\'s resources'));
  assert.match(consumers, /SELECT DISTINCT/);
  assert.doesNotMatch(consumers, /UPDATE|DELETE|INSERT/);
  const lifecycle = readFileSync(path.join(root, 'src/lib/admission/lifecycle.ts'), 'utf8');
  assert.match(lifecycle, /INSERT INTO admission_shares \(share_key, owner_id\)[\s\S]*?ON CONFLICT \(share_key\) DO NOTHING/);
  assert.match(lifecycle, /WHERE share_key = \$\{sql\(shareKey\)\} AND deleted_at IS NULL/);
});

test('a delete waits for no backup or restore: while one runs (it may be copying the folder) it is refused and nothing is deleted', async () => {
  const running = world({ backupRunning: true });
  await assert.rejects(running.folders.deleteUnusedSharedFolder('media'), (error: any) =>
    error.status === 409 && /A backup or restore is running/.test(error.message));
  assert.deepEqual(running.deleted, []);
  // Otherwise it holds the backup operation lock, then the inventory, until the volume is gone.
  const idle = world();
  await idle.folders.deleteUnusedSharedFolder('media');
  assert.deepEqual(idle.locks, ['operation', 'inventory', 'drive lets go of media', 'operation released']);
  assert.deepEqual(idle.deleted, ['default/media']);
});

test('while Drive\'s container is being made or replaced, a delete is refused at once with why, and nothing is deleted', async () => {
  const { folders, deleted } = world({ driveBusy: true });
  await assert.rejects(folders.deleteUnusedSharedFolder('media'), (error: Error) =>
    error.name === 'SharedFolderRefusedError' && error.message === 'Drive is being updated; try again in a few minutes');
  assert.deepEqual(deleted, []);
});

test('Incus\'s own delete refuses a mounted folder and reads that it is gone', async () => {
  const requests: string[] = [];
  let present = true;
  let usedBy: string[] = [];
  const storage = load('src/lib/market/storage.ts', {
    '../incus/server': {
      waitForOperation: async () => undefined,
      incusRequest: async (method: string, url: string) => {
        requests.push(`${method} ${url}`);
        if (method === 'DELETE') { present = false; return { type: 'sync', metadata: {} }; }
        if (!present) return { type: 'error', error_code: 404 };
        return { type: 'sync', metadata: { name: 'ye-shared-media', type: 'custom', content_type: 'filesystem', used_by: usedBy,
          config: { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media' } } };
      },
    },
    './update-admission': { withAppLifecycle: (_id: string, work: () => unknown) => work() },
    // Drive's older versions of it are let go by Spine first (a mounted snapshot keeps it from being deleted).
    '@/lib/drive/versions': { releaseDriveVersions: async (pool: string, volume: string) => { requests.push(`release ${pool}/${volume}`); return true; } },
  });
  usedBy = ['/1.0/instances/app-jellyfin'];
  await assert.rejects(storage.deleteSharedFolderVolume('default', 'media'), /still mounted by app-jellyfin/);
  assert.ok(!requests.some(request => request.startsWith('DELETE')));
  usedBy = [];
  await storage.deleteSharedFolderVolume('default', 'media');
  assert.deepEqual(requests.slice(-4), ['GET /1.0/storage-pools/default/volumes/custom/ye-shared-media', 'release default/ye-shared-media',
    'DELETE /1.0/storage-pools/default/volumes/custom/ye-shared-media', 'GET /1.0/storage-pools/default/volumes/custom/ye-shared-media']);
});

test('after a delete, installing qBittorrent makes a new empty ye-shared-media bound to the same share', async () => {
  const SHARE = '30000000-0000-4000-8000-000000000001';
  const OWNER = '10000000-0000-4000-8000-000000000001';
  const INSTALLATION = '40000000-0000-4000-8000-000000000001';
  // Incus: one storage location and its custom volumes (with the files each holds).
  const volumes = new Map<string, { config: Record<string, string>; description: string; usedBy: string[]; files: string[] }>([
    ['ye-shared-media', { description: 'YouEye shared media storage', usedBy: [], files: ['film.mkv'], config: {
      'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media', 'user.youeye.share_id': SHARE, 'user.youeye.data_owner_id': OWNER } }],
  ]);
  const incusRequest = async (method: string, url: string, body?: any) => {
    if (url === '/1.0/storage-pools?recursion=1') return { type: 'sync', metadata: [{ name: 'default', status: 'Created', driver: 'zfs', config: {} }] };
    if (url === '/1.0/storage-pools/default/resources') return { type: 'sync', metadata: { space: { total: 100, used: 10 } } };
    if (method === 'POST' && url === '/1.0/storage-pools/default/volumes/custom') {
      volumes.set(body.name, { config: { ...body.config }, description: body.description, usedBy: [], files: [] });
      return { type: 'sync', metadata: {} };
    }
    const name = decodeURIComponent(/\/volumes\/custom\/([^/?]+)$/.exec(url)?.[1] ?? '');
    const volume = volumes.get(name);
    if (method === 'DELETE') { volumes.delete(name); return { type: 'sync', metadata: {} }; }
    if (method === 'PUT' && volume) { volume.config = { ...body.config }; return { type: 'sync', metadata: {} }; }
    if (method === 'GET' && volume) {
      return { type: 'sync', metadata: { name, type: 'custom', content_type: 'filesystem', description: volume.description,
        used_by: volume.usedBy, config: volume.config } };
    }
    return { type: 'error', error_code: 404 };
  };
  const passThrough = (_id: string, work: () => unknown) => work();
  const storage = load('src/lib/market/storage.ts', {
    '../incus/server': { incusRequest, waitForOperation: async () => undefined },
    './update-admission': { withAppLifecycle: passThrough },
    '@/lib/drive/versions': { releaseDriveVersions: async () => true },
  });

  await storage.deleteSharedFolderVolume('default', 'media');
  assert.equal(volumes.has('ye-shared-media'), false);

  // The install: its storage first (Market engine), then its admission bind.
  const manifest = { metadata: { id: 'qbittorrent', name: 'qBittorrent' }, containers: [{ name: 'main', volumes: [
    { name: 'downloads', type: 'media', container: '/downloads', storageGroup: 'media', read_only: false }] }] };
  const planned = await storage.ensureAppStorage(manifest, {});
  assert.equal(planned.length, 1);
  assert.equal(planned[0].name, 'ye-shared-media');
  assert.equal(planned[0].created, true, 'a new folder is made');
  assert.deepEqual(volumes.get('ye-shared-media')?.files, [], 'and it is empty');
  assert.equal(volumes.get('ye-shared-media')?.config['user.youeye.share_id'], undefined);

  // The share table: the row from before the delete is still there (a delete never marks it deleted).
  const shares = [{ id: SHARE, share_key: 'media', owner_id: OWNER, deleted_at: null as string | null }];
  const sql: string[] = [];
  const saved: Array<Record<string, unknown>> = [];
  const identity = {
    identitySql: (value: string) => `'${value}'`,
    identityCommand: async (query: string) => {
      sql.push(query);
      const insert = /INSERT INTO admission_shares \(share_key, owner_id\)\s+VALUES \('([^']+)', '([^']+)'\)/.exec(query);
      if (insert && !shares.some(share => share.share_key === insert[1])) {
        shares.push({ id: '30000000-0000-4000-8000-0000000000ff', share_key: insert[1], owner_id: insert[2], deleted_at: null });
      }
    },
    identityRows: async (query: string) => {
      sql.push(query);
      const key = /FROM admission_shares\s+WHERE share_key = '([^']+)' AND deleted_at IS NULL/.exec(query)?.[1];
      if (key) return shares.filter(share => share.share_key === key && !share.deleted_at).map(({ id, owner_id }) => ({ id, owner_id }));
      return [];
    },
    ensureIdentitySchema: async () => undefined,
  };
  const none = {};
  const lifecycle = load('src/lib/admission/lifecycle.ts', {
    './reopen-sql': {},
    './store': {
      ensureAppAdmission: async () => ({ installationId: INSTALLATION, ownerId: OWNER }),
      reserveAppUserData: async () => undefined,
      saveResourceOwnership: async (record: Record<string, unknown>) => { saved.push(record); },
      getAdmissionPolicy: async () => null,
      setGateBypass: async () => undefined,
    },
    './gate-bypass': { isGateBypassList: () => false },
    '@/lib/market/public-access': { youeyeSignInOn: () => false },
    '@/lib/identity/forward-auth-cache': none,
    '@/lib/identity/store': identity,
    '@/lib/identity/internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './lookups': { resetProjectionAcknowledgements: async () => undefined },
    '@/lib/market/metadata': { saveInstallMetadata: async () => undefined },
    '@/lib/caddy/client': none, '@/lib/caddy/servers': none, '@/lib/identity/config': none, '@/lib/incus/container-ip': none, '@/lib/incus/instance-round': none,
    './projection': none, './runtime-ownership': none, '@/lib/market/frozen-manifest': none,
    '@/lib/apps/service-credential-store': none, '../../../../shared/app-service-credential': none,
    '@/lib/caddy/scoped-grant-admission': none, 'node:util': nodeRequire('node:util'),
    '@/lib/market/update-admission': { withAppLifecycle: passThrough },
    '@/lib/market/update-executor-lock': none, './start-pending': load('src/lib/admission/start-pending.ts', {}),
    '@/lib/market/storage': storage,
  });
  const metadata = { appId: 'qbittorrent', subdomain: 'qbittorrent', domain: 'box.test', containers: [],
    storageVolumes: planned };
  await lifecycle.bindInstalledAdmission(metadata, OWNER);

  assert.equal(shares.length, 1, 'no second share is made for the folder');
  assert.equal(volumes.get('ye-shared-media')?.config['user.youeye.share_id'], SHARE, 'the new folder carries the same share');
  assert.equal(volumes.get('ye-shared-media')?.config['user.youeye.data_owner_id'], OWNER);
  assert.equal(JSON.stringify(saved.map(record => [record.resourceId, record.scope, record.shareId])),
    JSON.stringify([['volume:ye-shared-media', 'shared', SHARE]]));
  assert.ok(sql.every(query => !/UPDATE admission_shares|DELETE FROM admission_shares/.test(query)), sql.join('\n'));
});

// An in-memory Incus with storage locations, custom volumes and app containers, for the storage functions alone.
function incusWorld(options: { pools?: string[]; unplugged?: string[]; volumes?: Record<string, { pool: string; config: Record<string, string> }>;
  instances?: Record<string, Record<string, Record<string, string>>>; readBackDrops?: boolean } = {}) {
  const pools = options.pools ?? ['default'];
  const volumes = new Map(Object.entries(options.volumes ?? {}));
  const instances = new Map(Object.entries(options.instances ?? {}).map(([name, devices]) => [name, { devices }]));
  const calls: string[] = [];
  const incusRequest = async (method: string, url: string, body?: any) => {
    calls.push(`${method} ${url}`);
    if (url === '/1.0/storage-pools?recursion=1') {
      return { type: 'sync', metadata: pools.map(name => ({ name, status: 'Created', driver: 'zfs',
        config: name === 'default' ? {} : { 'user.youeye.app_storage': 'true' } })) };
    }
    if (/^\/1\.0\/storage-pools\/[^/]+\/resources$/.test(url)) {
      // An unplugged external drive: Incus still lists the pool as Created, its resources can't be read.
      if (options.unplugged?.some(pool => url.includes(`/${pool}/`))) return { type: 'error', error_code: 500 };
      return { type: 'sync', metadata: { space: { total: 100, used: 10 } } };
    }
    const create = /^\/1\.0\/storage-pools\/([^/]+)\/volumes\/custom$/.exec(url);
    if (method === 'POST' && create) {
      if (volumes.has(body.name)) return { type: 'error', error_code: 409, error: 'exists' };
      volumes.set(body.name, { pool: decodeURIComponent(create[1]), config: { ...body.config } });
      return { type: 'sync', metadata: {} };
    }
    const custom = /^\/1\.0\/storage-pools\/([^/]+)\/volumes\/custom\/([^/?]+)$/.exec(url);
    if (custom) {
      const name = decodeURIComponent(custom[2]);
      const volume = volumes.get(name);
      if (method === 'GET' && volume && volume.pool === decodeURIComponent(custom[1])) {
        return { type: 'sync', metadata: { name, type: 'custom', content_type: 'filesystem', description: '', used_by: [], config: volume.config } };
      }
      return { type: 'error', error_code: 404 };
    }
    const instance = /^\/1\.0\/instances\/([^/?]+)$/.exec(url);
    if (instance) {
      const current = instances.get(decodeURIComponent(instance[1]));
      if (!current) return { type: 'error', error_code: 404 };
      if (method === 'GET') {
        return { type: 'sync', metadata: { name: instance[1], devices: structuredClone(current.devices),
          expanded_devices: { root: { type: 'disk', pool: 'default', path: '/' }, ...structuredClone(current.devices) } } };
      }
      if (method === 'PUT') {
        assert.equal(body.expanded_devices, undefined, 'a PUT never sends expanded_devices back');
        const devices = structuredClone(body.devices);
        // Incus refuses the whole write when two disks use one container path.
        const paths = new Map<string, string>();
        for (const [name, device] of Object.entries(devices) as Array<[string, Record<string, string>]>) {
          if (device.type !== 'disk') continue;
          if (paths.has(device.path)) {
            return { type: 'error', error_code: 400, error: `Invalid devices: Device validation failed for "${name}": More than one disk device uses the same path "${device.path}"` };
          }
          paths.set(device.path, name);
        }
        if (options.readBackDrops) for (const name of Object.keys(devices)) if (/^(shared|folder)-/.test(name)) delete devices[name];
        current.devices = devices;
        return { type: 'sync', metadata: {} };
      }
    }
    return { type: 'error', error_code: 404 };
  };
  const storage = load('src/lib/market/storage.ts', {
    '../incus/server': { incusRequest, waitForOperation: async () => undefined },
    './update-admission': { withAppLifecycle: (_id: string, work: () => unknown) => work() },
  });
  return { storage, volumes, instances, calls };
}

const sharedConfig = (group: string, extra: Record<string, string> = {}) => ({ 'user.youeye.kind': 'shared',
  'user.youeye.storage_group': group, 'user.youeye.app_id': '', ...extra });

test('a sidecar and main that both name a shared folder get one volume, mounted in each (Kavita in a sidecar)', async () => {
  const { storage, volumes } = incusWorld();
  const manifest = { metadata: { id: 'kavita', name: 'Kavita' }, containers: [
    { name: 'reader', volumes: [{ name: 'media', type: 'media', container: '/books', storageGroup: 'media', read_only: false }] },
    { name: 'main', volumes: [{ name: 'media', type: 'media', container: '/srv/media', storageGroup: 'media', read_only: false }] },
  ] };
  const planned = await storage.ensureAppStorage(manifest, {});
  assert.deepEqual([...volumes.keys()], ['ye-shared-media'], 'one household volume');
  assert.deepEqual(planned.map((volume: any) => [volume.containerName, volume.containerPath, volume.name, volume.sharedGroup, volume.created]), [
    ['app-kavita-reader', '/books', 'ye-shared-media', 'media', true],
    ['app-kavita-main', '/srv/media', 'ye-shared-media', 'media', false],
  ]);
  assert.equal(volumes.get('ye-shared-media')?.config['user.youeye.kind'], 'shared');
});

test('an update finds the shared folders it adds where they are, and makes one no app has only when it may', async () => {
  const { storage, volumes } = incusWorld({ pools: ['default', 'disk2'], volumes: {
    'ye-shared-media': { pool: 'disk2', config: sharedConfig('media', { 'user.youeye.share_id': 'S' }) },
  } });
  // Preflight: read only. media is where qBittorrent made it; books is not made yet.
  assert.deepEqual(await storage.ensureSharedFolderVolumes(['media', 'books'], { pool: 'default', create: false }), [
    { group: 'media', pool: 'disk2', name: 'ye-shared-media', created: false },
    { group: 'books', pool: 'default', name: 'ye-shared-books', created: false },
  ]);
  assert.equal(volumes.has('ye-shared-books'), false, 'the preflight makes nothing');
  // The update's journaled step makes it, as an install would: empty, open to the app's users, shifted, household.
  assert.deepEqual(await storage.ensureSharedFolderVolumes(['media', 'books'], { pool: 'default', create: true }), [
    { group: 'media', pool: 'disk2', name: 'ye-shared-media', created: false },
    { group: 'books', pool: 'default', name: 'ye-shared-books', created: true },
  ]);
  const books = volumes.get('ye-shared-books');
  assert.equal(books?.pool, 'default');
  assert.deepEqual([books?.config['user.youeye.kind'], books?.config['user.youeye.storage_group'], books?.config['user.youeye.app_id'],
    books?.config['initial.mode'], books?.config['security.shifted']], ['shared', 'books', '', '0777', 'true']);
  // Run again (a resumed update): nothing new.
  assert.equal((await storage.ensureSharedFolderVolumes(['books'], { pool: 'default', create: true }))[0].created, false);
  assert.equal(storage.sharedFolderPoolFor([
    { pool: 'disk2', sharedGroup: 'media', type: 'media' }, { pool: 'default', type: 'config' }, { pool: 'disk3', type: 'data' }]), 'disk3');
  assert.equal(storage.sharedFolderPoolFor([{ pool: 'disk2', type: 'media', attachmentOnly: true }]), 'default');
});

test('with a drive set up for apps unplugged, no shared folder is made: it may be on that drive', async () => {
  const { storage, volumes } = incusWorld({ pools: ['default', 'usb'], unplugged: ['usb'] });
  for (const create of [false, true]) {
    await assert.rejects(storage.ensureSharedFolderVolumes(['media'], { pool: 'default', create }), (error: Error & { locations?: string[] }) => {
      assert.equal(error.name, 'SharedFolderUnavailableError');
      assert.deepEqual(error.locations, ['usb']);
      assert.match(error.message, /The shared folder media is not on any connected storage location, and usb is not connected/);
      return true;
    });
  }
  // An install that names the folder refuses the same way, before it makes anything.
  await assert.rejects(storage.ensureAppStorage({ metadata: { id: 'qbittorrent', name: 'qBittorrent' }, containers: [{ name: 'main',
    volumes: [{ name: 'media', type: 'media', container: '/downloads', storageGroup: 'media', read_only: false }] }] }, {}),
  { name: 'SharedFolderUnavailableError' });
  assert.equal(volumes.size, 0);
  // One that is found on a connected location is used as it is.
  const found = incusWorld({ pools: ['default', 'usb'], unplugged: ['usb'], volumes: {
    'ye-shared-media': { pool: 'default', config: sharedConfig('media') } } });
  assert.equal((await found.storage.ensureSharedFolderVolumes(['media'], { pool: 'default', create: true }))[0].pool, 'default');
});

test('the update\'s preflight says why an added folder cannot be used: unplugged, foreign, or the error itself', () => {
  const provider = readFileSync(path.join(root, 'src/lib/market/update-provider.ts'), 'utf8');
  assert.match(provider, /error\.name === 'SharedFolderUnavailableError'\) code\('shared-folder-unavailable', message\)/);
  assert.match(provider, /not owned by this YouEye app\|foreign or unresolved household ownership\|ambiguous across storage locations[\s\S]{0,120}code\('foreign-volume'[\s\S]{0,120}throw error;/);
});

test('a volume of that name that is not the shared folder, or a gone storage location, is refused', async () => {
  const { storage } = incusWorld({ volumes: {
    'ye-shared-media': { pool: 'default', config: { 'user.youeye.kind': 'app', 'user.youeye.app_id': 'jellyfin' } },
    'ye-shared-books': { pool: 'default', config: sharedConfig('comics') },
  } });
  await assert.rejects(storage.ensureSharedFolderVolumes(['media'], { pool: 'default', create: true }), /not owned by this YouEye app/);
  await assert.rejects(storage.ensureSharedFolderVolumes(['books'], { pool: 'default', create: true }), /not owned by this YouEye app/);
  await assert.rejects(storage.ensureSharedFolderVolumes(['films'], { pool: 'gone', create: false }), /storage location is unavailable/);
  await assert.rejects(storage.ensureSharedFolderVolumes(['Bad'], { pool: 'default', create: false }), /invalid/);
});

test('an update mounts an added shared folder as shared-<group>, once, and refuses a device of that name that is not it', async () => {
  const { storage, instances, calls } = incusWorld({ instances: {
    'app-audiobookshelf': { volume0: { type: 'disk', pool: 'default', source: 'ye-app-audiobookshelf-main-config', path: '/config' } },
    'app-kavita-reader': { 'shared-media': { type: 'disk', pool: 'default', source: 'ye-shared-other', path: '/books' } },
  } });
  const media = { group: 'media', pool: 'default', name: 'ye-shared-media', containerPath: '/data' };
  await storage.changeFolderMounts('app-audiobookshelf', { shared: [media] });
  assert.deepEqual(instances.get('app-audiobookshelf')?.devices, {
    volume0: { type: 'disk', pool: 'default', source: 'ye-app-audiobookshelf-main-config', path: '/config' },
    'shared-media': { type: 'disk', pool: 'default', source: 'ye-shared-media', path: '/data' },
  });
  const puts = calls.filter(call => call.startsWith('PUT')).length;
  await storage.changeFolderMounts('app-audiobookshelf', { shared: [media] });
  assert.equal(calls.filter(call => call.startsWith('PUT')).length, puts, 'already mounted: nothing written');
  await assert.rejects(storage.changeFolderMounts('app-kavita-reader', { shared: [{ ...media, containerPath: '/books' }] }),
    /device named shared-media that is not the shared folder media/);
  await assert.rejects(storage.changeFolderMounts('app-gone', { shared: [media] }), /could not be read/);
});

test('an update changes household mounts: drops exactly the ones named, adds each at its place, read-only unless it writes', async () => {
  const media = { pool: 'default', name: 'ye-shared-media' };
  const own = { type: 'disk', pool: 'default', source: 'ye-app-jellyfin-main-config', path: '/config' };
  const { storage, instances, calls } = incusWorld({ instances: {
    'app-jellyfin': { volume0: own, volume1: { type: 'disk', pool: 'default', source: 'ye-shared-media', path: '/data' } },
  } });
  const narrow = { drop: [{ ...media, containerPath: '/data' }], add: [
    { ...media, logicalName: 'folder-movies', sourcePath: 'media/movies', containerPath: '/data/media/movies', readOnly: true },
    { ...media, logicalName: 'folder-tv', sourcePath: 'media/tv', containerPath: '/data/media/tv', readOnly: false },
  ] };
  await storage.changeFolderMounts('app-jellyfin', narrow);
  assert.deepEqual(instances.get('app-jellyfin')?.devices, {
    volume0: own,
    'folder-folder-movies': { type: 'disk', pool: 'default', source: 'ye-shared-media/media/movies', path: '/data/media/movies', readonly: 'true' },
    'folder-folder-tv': { type: 'disk', pool: 'default', source: 'ye-shared-media/media/tv', path: '/data/media/tv' },
  });
  const puts = calls.filter(call => call.startsWith('PUT')).length;
  await storage.changeFolderMounts('app-jellyfin', narrow);
  assert.equal(calls.filter(call => call.startsWith('PUT')).length, puts, 'done already: nothing written');
  // Read-only becomes writable: the old mount goes, the new one takes its device.
  await storage.changeFolderMounts('app-jellyfin', { drop: [{ ...media, sourcePath: 'media/movies', containerPath: '/data/media/movies' }],
    add: [{ ...narrow.add[0], readOnly: false }] });
  assert.equal(instances.get('app-jellyfin')?.devices['folder-folder-movies'].readonly, undefined);
  await assert.rejects(storage.changeFolderMounts('app-gone', narrow), /could not be read/);
  const lost = incusWorld({ readBackDrops: true, instances: { 'app-jellyfin': {} } });
  await assert.rejects(lost.storage.changeFolderMounts('app-jellyfin', { ...narrow, drop: [] }), /did not read back as set/);
});

test('a folder that becomes the whole space at the same path is one write, and so is the way back', async () => {
  const media = { pool: 'default', name: 'ye-shared-media' };
  const own = { type: 'disk', pool: 'default', source: 'ye-app-films-main-config', path: '/config' };
  // `folders: { movies: /data }` as an install mounts it.
  const folder = { type: 'disk', pool: 'default', source: 'ye-shared-media/media/movies', path: '/data', readonly: 'true' };
  const { storage, instances, calls } = incusWorld({ instances: { 'app-films': { volume0: own, volume1: folder } } });
  const devices = () => instances.get('app-films')?.devices;
  const writes = () => calls.filter(call => call.startsWith('PUT')).length;
  const toWhole = { shared: [{ ...media, group: 'media', containerPath: '/data' }],
    drop: [{ ...media, sourcePath: 'media/movies', containerPath: '/data' }] };
  await storage.changeFolderMounts('app-films', toWhole);
  const whole = { volume0: own, 'shared-media': { type: 'disk', pool: 'default', source: 'ye-shared-media', path: '/data' } };
  assert.deepEqual(devices(), whole);
  assert.equal(writes(), 1);
  await storage.changeFolderMounts('app-films', toWhole);
  assert.equal(writes(), 1, 'done already: nothing written');
  // `shared: { media: /data }` becomes folders again.
  await storage.changeFolderMounts('app-films', { drop: [{ ...media, containerPath: '/data' }],
    add: [{ ...media, logicalName: 'folder-movies', sourcePath: 'media/movies', containerPath: '/data', readOnly: true }] });
  assert.deepEqual(devices(), { volume0: own, 'folder-folder-movies': folder });
  assert.equal(writes(), 2);
  // A path something else of the container has: refused by Incus, and the container keeps what it had.
  await assert.rejects(storage.changeFolderMounts('app-films', { shared: [{ ...media, group: 'media', containerPath: '/config' }] }),
    /More than one disk device/);
  assert.deepEqual(devices(), { volume0: own, 'folder-folder-movies': folder });
});

test('a mount that does not read back as set fails the step', async () => {
  const { storage } = incusWorld({ readBackDrops: true, instances: { 'app-audiobookshelf': {} } });
  await assert.rejects(storage.changeFolderMounts('app-audiobookshelf',
    { shared: [{ group: 'media', pool: 'default', name: 'ye-shared-media', containerPath: '/data' }] }), /did not read back as set/);
});

test('the updater makes the added folders first, mounts each container\'s before its rebuild, and records them with the release', () => {
  const updater = readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8');
  const at = (pattern: RegExp) => {
    const match = pattern.exec(updater);
    assert.ok(match, `${pattern} is in updater.ts`);
    return match.index;
  };
  const ensure = at(/transaction\.mutate\('ensure-shared-folders', \(\) => ensureSharedFolderVolumes\(/);
  const attach = at(/transaction\.mutate\(`change-folder-mounts-\$\{i\}`, \(\) => changeFolderMounts\(/);
  assert.ok(ensure < at(/── Step 5: Update containers by type/) && attach < at(/── Step 5/), 'both before the containers change');
  // OCI: stopped, then mounted, then rebuilt (its image volumes are made around the mounts it has).
  const oci = updater.slice(at(/transaction\.mutate\(`stop-runtime-\$\{i\}`/), at(/transaction\.mutate\(`oci-replace-\$\{i\}`/));
  assert.match(oci, /await mountAddedFolders\(i\);/);
  // Native: mounted before the rebase and the new package.
  const native = updater.slice(at(/const stagedArtifact = stagedNativeArtifacts/), at(/transaction\.mutate\(`native-rebase-\$\{i\}`/));
  assert.match(native, /await mountAddedFolders\(i\);/);
  // The record names them in the journaled metadata step, which the rollback restores (update-provider.ts restore()).
  const record = at(/installMeta\.sharedFolders = \[\.\.\.new Set/);
  assert.ok(record < at(/transaction\.mutate\('publish-install-metadata'/));
  const provider = readFileSync(path.join(root, 'src/lib/market/update-provider.ts'), 'utf8');
  assert.match(provider, /'jobContainers', 'jobImages', 'routes', 'storageVolumes', 'sharedFolders', 'householdFolders'\] as const/);
});

test('the app\'s page lists its shared folders from its install record, and an update history entry names the added ones', () => {
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
  assert.match(read('src/app/api/apps/unified/route.ts'),
    /\.\.\.\(meta\.sharedFolders\?\.length \? \{ sharedFolders: \[\.\.\.meta\.sharedFolders\] \} : \{\}\)/);
  assert.match(read('src/components/settings-shell/apps-client.tsx'), /t\("usesSharedFolders", \{/);
  assert.match(read('src/components/settings-shell/updates-client.tsx'), /t\("recent\.sharedFolders", \{/);
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(read(`messages/${locale}.json`));
    for (const text of [messages.settingsApps.usesSharedFolders, messages.settingsUpdates.recent.sharedFolders]) {
      assert.match(text, /\{count, plural, one \{.*\{folders\}.*\} other \{.*\{folders\}.*\}\}/, `${locale}: ${text}`);
    }
  }
});
