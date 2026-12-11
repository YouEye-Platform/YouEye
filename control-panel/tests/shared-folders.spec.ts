import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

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
  new Function('require', 'exports', output)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:')) return nodeRequire(name);
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}

const app = (appId: string, groups: string[]) => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}` }],
  storageVolumes: groups.map(group => ({ pool: 'default', name: `ye-shared-${group}`, sharedGroup: group, containerName: `app-${appId}` })) });

function world(options: { installed?: unknown[]; retained?: unknown[]; consumers?: Record<string, string[]>; installing?: string[];
  reserved?: boolean; volumes?: Array<Record<string, unknown>>; backupRunning?: boolean } = {}) {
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
        isReserved: () => options.reserved === true,
      }),
    },
    './update-executor-lock': { isAppUpdateExecutorLockBusy: (error: unknown) => error instanceof Error && error.name === 'AppUpdateExecutorLockBusyError' },
    '@/lib/admission/lookups': {
      // YouEye ID's read of the apps that count a share (an internal API operation).
      shareConsumers: async (group: string) => { sql.push(`shareConsumers ${group}`); return options.consumers?.[group] ?? []; },
    },
  });
  return { folders, sql, deleted, locks };
}

test('each shared folder is listed with its apps, the kept data that counts it and foreign mounts', async () => {
  const { folders } = world({
    installed: [app('jellyfin', ['media']), app('qbittorrent', ['media'])],
    retained: [app('calibre', ['books'])],
    consumers: { media: ['jellyfin', 'qbittorrent'], books: ['readarr'] },
    volumes: [
      { group: 'media', pool: 'default', name: 'ye-shared-media', usedBy: ['app-jellyfin', 'app-qbittorrent', 'app-stray'], sizeBytes: 1024 },
      { group: 'books', pool: 'default', name: 'ye-shared-books', usedBy: [], sizeBytes: null },
    ],
  });
  assert.equal(JSON.stringify(await folders.listSharedFolders()), JSON.stringify([
    { name: 'media', pool: 'default', volume: 'ye-shared-media', sizeBytes: 1024, apps: ['jellyfin', 'qbittorrent'], keptBy: [], mountedBy: ['app-stray'] },
    { name: 'books', pool: 'default', volume: 'ye-shared-books', sizeBytes: null, apps: [], keptBy: ['calibre', 'readarr'], mountedBy: [] },
  ]));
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
  assert.deepEqual(idle.locks, ['operation', 'inventory', 'operation released']);
  assert.deepEqual(idle.deleted, ['default/media']);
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
  });
  usedBy = ['/1.0/instances/app-jellyfin'];
  await assert.rejects(storage.deleteSharedFolderVolume('default', 'media'), /still mounted by app-jellyfin/);
  assert.ok(!requests.some(request => request.startsWith('DELETE')));
  usedBy = [];
  await storage.deleteSharedFolderVolume('default', 'media');
  assert.deepEqual(requests.slice(-3), ['GET /1.0/storage-pools/default/volumes/custom/ye-shared-media',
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
    './store': {
      ensureAppAdmission: async () => ({ installationId: INSTALLATION, ownerId: OWNER }),
      reserveAppUserData: async () => undefined,
      saveResourceOwnership: async (record: Record<string, unknown>) => { saved.push(record); },
      getAdmissionPolicy: async () => null,
    },
    '@/lib/identity/store': identity,
    '@/lib/identity/internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './lookups': { resetProjectionAcknowledgements: async () => undefined },
    '@/lib/market/metadata': { saveInstallMetadata: async () => undefined },
    '@/lib/caddy/client': none, '@/lib/caddy/servers': none, '@/lib/identity/config': none, '@/lib/incus/container-ip': none,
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
