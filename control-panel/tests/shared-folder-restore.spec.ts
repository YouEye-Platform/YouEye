import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as storagePlaces from '../src/lib/storage-places';

// A restore gives a shared folder back only when it is picked: from the recovery point's own copy, or for a point
// made before shared folders had one, from the first backup of an app that used it whose install record lists it.
// Every picked copy is decrypted and checked before anything changes; the swap stops the apps on the folder and
// starts them again, also when it fails.
const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const nodeRequire = createRequire(import.meta.url);

async function statfsFreeBytes(folder: string): Promise<number> {
  const stats = await statfs(folder);
  return Number(stats.bavail) * Number(stats.bsize);
}

function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name in mocks) return mocks[name];
    // The copies an app restore left (none here): a refusal for space stays as it is.
    if (name === './leftovers') return { withRestoreCopiesHint: async (reason: string) => reason };
    if (name.startsWith('node:')) return nodeRequire(name);
    // Spine's free space outside the system reserve: here, what statfs says.
    if (name === '@/lib/spine/free-space') return { stagingFreeBytes: statfsFreeBytes };
    // Where Homes and shared folders are; no record on this machine unless a test makes one.
    if (/(^|\/)storage-places$/.test(name)) return storagePlaces;
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}

const app = (appId: string, groups: string[]) => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}` }],
  storageVolumes: groups.map(group => ({ pool: 'default', name: `ye-shared-${group}`, sharedGroup: group, containerName: `app-${appId}` })) });
const JELLYFIN = app('jellyfin', ['media']);
const QBITTORRENT = app('qbittorrent', ['media']);
const NOTES = app('notes', []);

async function world(t: test.TestContext, options: { failSwap?: boolean; left?: Record<string, unknown>; reserved?: boolean; away?: boolean;
  installed?: unknown[]; devices?: Record<string, unknown>; placeRefused?: string } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'shared-folder-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const staging = path.join(dir, 'staging');
  const calls: string[] = [];
  // What each archive decrypts to, by its path.
  const archives = new Map<string, Record<string, unknown>>();
  const spineClient = {
    async restoreArchive(params: { archive_path: string; staging_dir: string }) {
      calls.push(`decrypt ${path.basename(params.archive_path)}`);
      for (const [name, content] of Object.entries(archives.get(params.archive_path) ?? {})) {
        await mkdir(path.dirname(path.join(params.staging_dir, name)), { recursive: true });
        await writeFile(path.join(params.staging_dir, name), JSON.stringify(content));
      }
      return { staging_dir: params.staging_dir, message: 'ok' };
    },
    async restoreSharedFolder(params: Record<string, unknown>) {
      calls.push(`swap ${params.group} ${params.pool} ${params.share_id ?? '-'} ${existsSync(String(params.staging_dir)) ? 'staged' : 'missing'}`);
      if (options.failSwap) throw new Error('import failed');
      return { status: 'restored', volume: `ye-shared-${params.group}`, replaced: true, instances: [] };
    },
  };
  const running = new Set(['app-jellyfin', 'app-qbittorrent']);
  const mocks = {
    '@/lib/spine/client': { spineClient },
    '@/lib/market/update-admission': {
      withAppInventory: (work: () => unknown) => work(),
      withAppLifecycles: (apps: string[], work: () => unknown) => { calls.push(`lifecycles ${apps.join(',')}`); return work(); },
      appUpdateJournalStore: () => ({ withAdmission: (work: () => unknown) => work(),
        isReserved: (resource: { kind: string; scope: string; name: string }) => {
          calls.push(`reserved? ${resource.kind} ${resource.scope}/${resource.name}`);
          return options.reserved === true;
        } }),
    },
    '@/lib/market/update-executor-lock': { isAppUpdateExecutorLockBusy: () => false },
    // After a failed swap: whether the apps still have their device on the folder.
    '@/lib/incus/server': { incusRequest: async () => ({ type: 'sync', metadata: { devices: calls.some(call => call.startsWith('swap')) && options.left ? options.left
      : options.devices ?? { media: { type: 'disk', pool: 'tank', source: 'ye-shared-media', path: '/data' } } } }) },
    './workspace': {
      BACKUP_STAGING_ROOT: staging,
      runningContainers: async (names: string[]) => names.filter(name => running.has(name)).sort(),
    },
    './full-restore': { readBackupEncryption: () => undefined },
    '@/lib/admission/lookups': {
      currentShare: async (group: string) => group === 'media' ? { id: 'share-1', ownerId: 'owner-1' } : null,
    },
    '@/lib/market/metadata': { listInstalledApps: async () => options.installed ?? [JELLYFIN, QBITTORRENT, NOTES] },
    // Spine makes the places the apps mount alone (tests/household-folders.spec.ts).
    '@/lib/market/household-folders': {
      makeHouseholdPlaces: async (folders: Array<{ kind: string }>, volumes: Array<{ pool: string; name: string; sharedGroup: string }>) => {
        calls.push(`places ${folders.map(folder => folder.kind).join(',')} in ${volumes.map(volume => `${volume.pool}/${volume.name}`).join(',')}`);
        if (options.placeRefused) throw Object.assign(new Error(options.placeRefused), /is a link/.test(options.placeRefused) ? { name: 'HouseholdPlaceRefusedError' } : {});
      },
    },
    '@/lib/market/storage': {
      listSharedFolderVolumes: async () => [{ group: 'media', pool: 'tank', name: 'ye-shared-media', usedBy: ['app-jellyfin', 'app-qbittorrent'], sizeBytes: 1,
        ...(options.away ? { available: false } : {}) }],
      bindSharedVolumeOwnership: async (volume: { pool: string; name: string }, id: string) => { calls.push(`bind ${volume.pool}/${volume.name} ${id}`); },
    },
    './shared-backup': {
      sharedFolderContainers: (folder: { usedBy: string[] }) => [...folder.usedBy].sort(),
    },
    '@/lib/drive/keeper': { holdDrive: async () => { calls.push('drive held'); return () => { calls.push('drive let go'); }; } },
    '@/lib/maintenance/container-maintenance': {
      withContainerMaintenance: async (names: string[], work: () => Promise<unknown>) => {
        calls.push(`hold ${names.join(',')}`);
        try { return await work(); } finally { calls.push('release'); }
      },
    },
    '@/lib/incus/snapshot': {
      stopContainer: async (name: string) => { calls.push(`stop ${name}`); running.delete(name); },
      startContainer: async (name: string) => { calls.push(`start ${name}`); running.add(name); },
    },
    // The restored folder's marker is cleared and its household access asked for again.
    '@/lib/market/shared-folder-access': {
      sharedFolderRestored: async (pool: string, volume: string) => { calls.push(`household access ${pool}/${volume}`); return { state: 'running' }; },
    },
  };
  const restore = load('src/lib/backup/shared-restore.ts', mocks);
  const set = path.join(dir, 'set');
  const addArchive = async (relative: string, content: Record<string, unknown>) => {
    const file = path.join(set, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'encrypted');
    archives.set(file, content);
  };
  const recovery = (names: string[]) => ({ schema: 'youeye.backup.incus.v1', runtimes: [],
    volumes: names.map(name => ({ pool: 'old', name, file: `incus/volumes/old/${name}.tar.gz` })) });
  const appArchive = (appId: string, groups: string[]) => ({
    'backup-meta.json': { schema: 'youeye.backup.app-meta.v1', appId },
    'install.json': app(appId, groups),
    'incus/recovery.json': recovery([`app-${appId}-data`, ...groups.map(group => `ye-shared-${group}`)]),
  });
  return { restore, calls, set, staging, addArchive, appArchive, recovery, running };
}

test('a point offers the shared folders it holds, or for an older point the ones its apps use here', async t => {
  const { restore } = await world(t);
  const installed = [JELLYFIN, QBITTORRENT, NOTES, app('calibre', ['books'])];
  assert.equal(JSON.stringify(restore.restorableSharedFolders({ apps: ['notes'], shared_folders: ['media'] }, installed)),
    JSON.stringify([{ name: 'media', apps: ['jellyfin', 'qbittorrent'] }]));
  assert.equal(JSON.stringify(restore.restorableSharedFolders({ apps: ['notes'], shared_folders: [] }, installed)), '[]');
  // An older point (no list, or null from an older catalog): each folder from the first of its apps' backups.
  for (const shared_folders of [undefined, null]) {
    assert.equal(JSON.stringify(restore.restorableSharedFolders({ apps: ['qbittorrent', 'notes', 'calibre'], shared_folders }, installed)),
      JSON.stringify([{ name: 'books', fromApp: 'calibre', apps: ['calibre'] }, { name: 'media', fromApp: 'qbittorrent', apps: ['jellyfin', 'qbittorrent'] }]));
  }
  assert.equal(JSON.stringify(restore.restorableSharedFolders({ apps: ['notes'] }, installed)), '[]');  // What the box has now: a folder it lacks is picked for the owner.
  assert.equal(JSON.stringify(restore.restorableSharedFolders({ apps: [], shared_folders: ['books', 'media'] }, installed, new Set(['media']))),
    JSON.stringify([{ name: 'books', apps: ['calibre'], onBox: false }, { name: 'media', apps: ['jellyfin', 'qbittorrent'], onBox: true }]));
});

test('the request names each shared folder once, by a valid name', async t => {
  const { restore } = await world(t);
  assert.deepEqual([...restore.parseSharedFolderSelection(undefined)], []);
  assert.deepEqual([...restore.parseSharedFolderSelection(['media', 'books'])], ['media', 'books']);
  for (const bad of ['media', ['media', 'media'], ['../x'], ['Media'], [1], Array.from({ length: 65 }, (_, i) => `f${i}`)]) {
    assert.equal(restore.parseSharedFolderSelection(bad), null, JSON.stringify(bad));
  }
});

test('an older set gives the folder from the first app backup that lists it', async t => {
  const { restore, calls, set, staging, addArchive, appArchive } = await world(t);
  await mkdir(set, { recursive: true });
  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: ['jellyfin', 'qbittorrent'] }));
  // Jellyfin's backup was made by a version that kept its media elsewhere: it does not list the folder.
  await addArchive('youeye/apps/jellyfin/jellyfin-1.tar.enc', appArchive('jellyfin', []));
  await addArchive('youeye/apps/qbittorrent/qbittorrent-1.tar.enc', appArchive('qbittorrent', ['media']));
  const prepared = await restore.prepareSharedFolderCopies({ backupPath: set, passphrase: 'p', groups: ['media'],
    installed: [JELLYFIN, QBITTORRENT, NOTES] }, () => undefined);
  assert.equal(JSON.stringify(prepared.map((copy: { group: string; from: unknown }) => ({ group: copy.group, from: copy.from }))),
    JSON.stringify([{ group: 'media', from: { kind: 'app', appId: 'qbittorrent' } }]));
  assert.deepEqual(calls, ['decrypt jellyfin-1.tar.enc', 'decrypt qbittorrent-1.tar.enc']);
  assert.deepEqual(await readdir(path.join(staging, 'restore')), [path.basename(prepared[0].stagingDir)], 'the copy that did not hold it is removed');
  await restore.discardSharedFolderCopies(prepared);
  assert.deepEqual(await readdir(path.join(staging, 'restore')), []);
});

test('a folder on storage that isn\'t connected refuses before anything is decrypted', async t => {
  const { restore, calls, set, addArchive, recovery } = await world(t, { away: true });
  await mkdir(set, { recursive: true });
  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: [], sharedFolders: ['media'] }));
  await addArchive('youeye/shared/media/shared-media-1.tar.enc', {
    'shared-meta.json': { schema: 'youeye.backup.shared-meta.v1', group: 'media' },
    'incus/recovery.json': recovery(['ye-shared-media']),
  });
  await assert.rejects(restore.prepareSharedFolderCopies({ backupPath: set, passphrase: 'p', groups: ['media'], installed: [] }, () => undefined),
    (error: Error & { code?: string }) => error.code === 'not-connected'
      && error.message === "The shared folder media is on storage that isn't connected; connect it first");
  assert.deepEqual(calls, []);
});

test('a set with its own copy uses it; a set that holds none refuses before anything changes', async t => {
  const { restore, calls, set, staging, addArchive, appArchive, recovery } = await world(t);
  await mkdir(set, { recursive: true });
  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: ['qbittorrent'], sharedFolders: ['media'] }));
  await addArchive('youeye/shared/media/shared-media-1.tar.enc', {
    'shared-meta.json': { schema: 'youeye.backup.shared-meta.v1', group: 'media' },
    'incus/recovery.json': recovery(['ye-shared-media']),
  });
  await addArchive('youeye/apps/qbittorrent/qbittorrent-1.tar.enc', appArchive('qbittorrent', []));
  const installed = [JELLYFIN, QBITTORRENT, app('calibre', ['books'])];
  const prepared = await restore.prepareSharedFolderCopies({ backupPath: set, passphrase: 'p', groups: ['media'], installed }, () => undefined);
  assert.equal(JSON.stringify(prepared[0].from), JSON.stringify({ kind: 'shared' }));
  assert.deepEqual(calls, ['decrypt shared-media-1.tar.enc']);
  await restore.discardSharedFolderCopies(prepared);

  // A set made since shared folders have their own entry, without books: its app backups hold none.
  calls.length = 0;
  await assert.rejects(restore.prepareSharedFolderCopies({ backupPath: set, passphrase: 'p', groups: ['media', 'books'], installed }, () => undefined),
    /holds no copy of the shared folder books; nothing was restored/);
  assert.deepEqual(calls, ['decrypt shared-media-1.tar.enc'], 'no app backup is tried for a newer set');
  assert.deepEqual(await readdir(path.join(staging, 'restore')), [], 'the copies already made are removed');

  // An older set whose app backups do not list the folder.
  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: ['qbittorrent'] }));
  await rm(path.join(set, 'youeye', 'shared'), { recursive: true });
  await assert.rejects(restore.prepareSharedFolderCopies({ backupPath: set, passphrase: 'p', groups: ['media'], installed }, () => undefined),
    /holds no copy of the shared folder media/);
  assert.deepEqual(await readdir(path.join(staging, 'restore')), []);
});

test('the swap stops the apps on the folder, gives it the box\'s share identity and starts them again', async t => {
  const { restore, calls, staging } = await world(t);
  const stagingDir = path.join(staging, 'shared-media-x');
  await mkdir(stagingDir, { recursive: true });
  await restore.restoreSharedFolders([{ group: 'media', stagingDir, from: { kind: 'shared' } }], () => undefined);
  // Drive is held from its keeper around the whole swap.
  assert.deepEqual(calls, ['drive held', 'lifecycles jellyfin,qbittorrent', 'hold app-jellyfin,app-qbittorrent', 'reserved? volume tank/ye-shared-media',
    'stop app-jellyfin', 'stop app-qbittorrent',
    'swap media tank share-1 staged', 'bind tank/ye-shared-media share-1', 'start app-jellyfin', 'start app-qbittorrent',
    'household access tank/ye-shared-media', 'release', 'drive let go']);
});

// Jellyfin mounts Movies alone: its device's source is the volume and one folder in it.
const movie = (space: string, kind: string) => ({ kind, container: 'main', access: 'read', space, at: `media/${kind}` });
const JELLYFIN_MOVIES = { ...JELLYFIN, householdFolders: [movie('media', 'movies'), movie('personal', 'photos')] };
const MOVIES_DEVICE = { movies: { type: 'disk', pool: 'tank', source: 'ye-shared-media/media/movies', path: '/movies' } };

test('the folders an app mounts alone are made in the restored copy before the app starts', async t => {
  const { restore, calls, staging } = await world(t, { installed: [JELLYFIN_MOVIES, QBITTORRENT, NOTES] });
  const stagingDir = path.join(staging, 'shared-media-x');
  await mkdir(stagingDir, { recursive: true });
  await restore.restoreSharedFolders([{ group: 'media', stagingDir, from: { kind: 'shared' } }], () => undefined);
  assert.deepEqual(calls.slice(6, 11), ['swap media tank share-1 staged', 'bind tank/ye-shared-media share-1',
    'places movies in tank/ye-shared-media', 'start app-jellyfin', 'start app-qbittorrent']);
});

test('an app whose folder is a link in the restored copy stays off with the reason; the others start', async t => {
  const { restore, calls, staging } = await world(t, { installed: [JELLYFIN_MOVIES, QBITTORRENT, NOTES],
    placeRefused: 'movies in media/movies is a link, not a folder' });
  const stagingDir = path.join(staging, 'shared-media-x');
  await mkdir(stagingDir, { recursive: true });
  await assert.rejects(restore.restoreSharedFolders([{ group: 'media', stagingDir, from: { kind: 'shared' } }], () => undefined),
    /app-jellyfin \(movies in media\/movies is a link, not a folder\)/);
  assert.ok(!calls.includes('start app-jellyfin'));
  assert.ok(calls.includes('start app-qbittorrent'));
});

test('after a failed swap an app that mounts one folder of the space has it back and starts', async t => {
  const { restore, calls, staging } = await world(t, { failSwap: true, installed: [JELLYFIN_MOVIES, QBITTORRENT, NOTES], devices: MOVIES_DEVICE,
    placeRefused: 'Spine did not answer' });
  const stagingDir = path.join(staging, 'shared-media-x');
  await mkdir(stagingDir, { recursive: true });
  await assert.rejects(restore.restoreSharedFolders([{ group: 'media', stagingDir, from: { kind: 'shared' } }], () => undefined),
    /the shared folder media was not restored and is as it was \(import failed\)/);
  assert.deepEqual(calls.filter(call => /^(start|places)/.test(call)), ['places movies in tank/ye-shared-media', 'start app-jellyfin', 'start app-qbittorrent']);
  // A folder whose name only begins the same is another volume.
  const other = await world(t, { failSwap: true, left: { x: { type: 'disk', pool: 'tank', source: 'ye-shared-media-old/media/movies', path: '/m' } } });
  await mkdir(path.join(other.staging, 'shared-media-y'), { recursive: true });
  await assert.rejects(other.restore.restoreSharedFolders([{ group: 'media', stagingDir: path.join(other.staging, 'shared-media-y'), from: { kind: 'shared' } }], () => undefined),
    /stay off until then/);
});

test('after a failed swap an app with only some of its folders back stays off; one over a link is named with the reason', async t => {
  const both = { ...MOVIES_DEVICE, tv: { type: 'disk', pool: 'tank', source: 'ye-shared-media/media/tv', path: '/tv' } };
  const half = await world(t, { failSwap: true, installed: [JELLYFIN_MOVIES, NOTES], devices: both, left: MOVIES_DEVICE });
  await mkdir(path.join(half.staging, 'shared-media-x'), { recursive: true });
  await assert.rejects(half.restore.restoreSharedFolders([{ group: 'media', stagingDir: path.join(half.staging, 'shared-media-x'), from: { kind: 'shared' } }], () => undefined),
    /its files are kept whole .* and app-jellyfin, app-qbittorrent stay off until then/);
  assert.ok(!half.calls.some(call => call.startsWith('start')), half.calls.join('\n'));

  const link = await world(t, { failSwap: true, installed: [JELLYFIN_MOVIES, QBITTORRENT, NOTES], placeRefused: 'movies in media/movies is a link, not a folder' });
  await mkdir(path.join(link.staging, 'shared-media-y'), { recursive: true });
  await assert.rejects(link.restore.restoreSharedFolders([{ group: 'media', stagingDir: path.join(link.staging, 'shared-media-y'), from: { kind: 'shared' } }], () => undefined),
    /is as it was \(import failed; app-jellyfin \(movies in media\/movies is a link, not a folder\) did not start again\)/);
  assert.deepEqual(link.calls.filter(call => call.startsWith('start')), ['start app-qbittorrent']);
});

test('a swap that fails starts the apps again and says the folder is as it was', async t => {
  const { restore, calls, staging, running } = await world(t, { failSwap: true });
  running.delete('app-jellyfin'); // stopped by its owner: it stays stopped
  const stagingDir = path.join(staging, 'shared-media-x');
  await mkdir(stagingDir, { recursive: true });
  await assert.rejects(restore.restoreSharedFolders([{ group: 'media', stagingDir, from: { kind: 'app', appId: 'qbittorrent' } }], () => undefined),
    /the shared folder media was not restored and is as it was \(import failed\)/);
  assert.deepEqual(calls.slice(4), ['stop app-qbittorrent', 'swap media tank share-1 staged', 'start app-qbittorrent', 'release', 'drive let go']);
});

test('a swap whose folder Spine could not put back yet leaves the apps off and says the files are kept', async t => {
  const { restore, calls, staging } = await world(t, { failSwap: true, left: {} });
  const stagingDir = path.join(staging, 'shared-media-x');
  await mkdir(stagingDir, { recursive: true });
  await assert.rejects(restore.restoreSharedFolders([{ group: 'media', stagingDir, from: { kind: 'shared' } }], () => undefined),
    /the shared folder media was not restored; its files are kept whole and are put back at the next restore of the folder or the next start of the system service, and app-jellyfin, app-qbittorrent stay off until then/);
  assert.ok(!calls.some(call => call.startsWith('start')), calls.join('\n'));
});

test('a folder reserved by an unfinished app update is refused before any app stops', async t => {
  const { restore, calls, staging } = await world(t, { reserved: true });
  const stagingDir = path.join(staging, 'shared-media-x');
  await mkdir(stagingDir, { recursive: true });
  await assert.rejects(restore.restoreSharedFolders([{ group: 'media', stagingDir, from: { kind: 'shared' } }], () => undefined),
    /media was not restored and is as it was \(media is held by an unfinished app update\)/);
  assert.ok(!calls.some(call => call.startsWith('stop') || call.startsWith('swap')), calls.join('\n'));
});

test('a folder whose copy does not fit on Data is refused before anything is decrypted', async t => {
  const { restore, calls, set, addArchive, recovery } = await world(t);
  await mkdir(set, { recursive: true });
  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: [], sharedFolders: ['media'] }));
  await addArchive('youeye/shared/media/shared-media-1.tar.enc', {
    'shared-meta.json': { schema: 'youeye.backup.shared-meta.v1', group: 'media' },
    'incus/recovery.json': recovery(['ye-shared-media']),
  });
  await assert.rejects(restore.prepareSharedFolderCopies({ backupPath: set, passphrase: 'p', groups: ['media'], installed: [] },
    () => undefined, async () => 512 * 1024 ** 2),
  /Not enough free space on Data to restore the shared folder media \(needs about 1\.0 GB, 0\.5 GB free\); nothing was restored/);
  assert.deepEqual(calls, []);
});

async function restoreRoute(t: test.TestContext, options: { failShared?: boolean; aiOff?: string } = {}) {
  const { restore } = await world(t);
  const calls: string[] = [];
  const statuses: Array<Record<string, unknown>> = [];
  const route = load('src/app/api/backup/restore/route.ts', {
    'next/server': {},
    '@/lib/market/update-admission': {
      holdPlatformLifecycle: async () => ({ run: (work: () => unknown) => work(), release() {} }),
      withUserOperationLockWait: (work: () => unknown) => work(),
    },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: () => false },
    '@/lib/auth': { getSession: async () => ({ isAdmin: true }), verifyCSRFToken: async () => true },
    '@/lib/backup/full-restore': {
      restoreApps: async (config: { appIds: string[] }, relay: (event: object) => void) => {
        calls.push(`apps ${config.appIds.join(',')}`);
        if (options.aiOff) relay({ status: 'progress', message: 'back with AI off', aiOff: options.aiOff });
      },
      fullRestore: async () => { calls.push('full'); }, rollBackRestore: async () => { calls.push('rollback'); },
      holdRestoreServices: () => () => undefined,
    },
    '@/lib/backup/platform-backup': {
      validateBackupPassphrase: (value: unknown) => String(value),
      validateRestoreOperationId: (value: unknown) => String(value),
      withRestoreLock: (work: () => Promise<unknown>) => work(),
      holdBackupOperations: () => () => undefined,
      writeRestoreStatus: async (status: Record<string, unknown>) => { statuses.push(status); },
      readRestoreStatus: async () => null,
      recoveryImportErrorMessage: () => 'import failed', recoveryPointBusy: () => false, backupSetPath: () => '/nowhere',
    },
    '@/lib/spine/client': { spineClient: {
      getExternalRecoveryPoints: async () => ({ recovery_points: [
        { backup_id: 'backup-1', created_at: '2026-12-01T00:00:00Z', apps: ['qbittorrent'], size_bytes: 1, shared_folders: ['media'] }] }),
      importBackupSet: async () => ({ backup_path: '/nowhere/backup-1' }),
      restartControl: async () => { calls.push('restart'); },
    } },
    '@/lib/market/install-tracker': { logOperationFailure() {} },
    '@/lib/market/metadata': { listInstalledApps: async () => [JELLYFIN, QBITTORRENT] },
    '@/lib/backup/shared-restore': {
      parseSharedFolderSelection: restore.parseSharedFolderSelection,
      restorableSharedFolders: restore.restorableSharedFolders,
      prepareSharedFolderCopies: async (config: { groups: string[] }) => {
        calls.push(`prepare ${config.groups.join(',')}`);
        return config.groups.map(group => ({ group, stagingDir: `/staging/${group}`, from: { kind: 'shared' } }));
      },
      restoreSharedFolders: async (copies: Array<{ group: string }>) => {
        calls.push(`swap ${copies.map(copy => copy.group).join(',')}`);
        if (options.failShared) throw new Error('the shared folder media was not restored and is as it was (x)');
      },
      discardSharedFolderCopies: async (copies: Array<{ group: string }>) => { calls.push(`discard ${copies.length}`); },
    },
    '@/lib/backup/home-restore': {
      parseHomeFolderSelection: () => [], restorableHomeFolders: () => [], prepareHomeFolderCopies: async () => [],
      restoreHomeFolders: async () => {}, discardHomeFolderCopies: async () => {},
    },
  });
  const post = async (body: Record<string, unknown>) => {
    const response: Response = await route.POST(new Request('https://cp.example.test/api/backup/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 't' },
      body: JSON.stringify({ backupId: 'backup-1', mediaId: 'drive-1', confirm: true, passphrase: 'a long passphrase', operationId: 'op-1', ...body }),
    }));
    return { status: response.status, text: await response.text() };
  };
  return { post, calls, statuses };
}

test('the restore request checks the picked shared folders before anything happens', async t => {
  const { post, calls } = await restoreRoute(t);
  assert.equal((await post({ sharedFolders: 'media' })).status, 400);
  const foreign = await post({ sharedFolders: ['books'] });
  assert.equal(foreign.status, 400);
  assert.match(foreign.text, /does not hold/);
  const none = await post({ sharedFolders: [] });
  assert.equal(none.status, 400);
  assert.match(none.text, /at least one app, shared folder or Home folder/);
  assert.deepEqual(calls, []);
});

test('a shared folder alone is restored without any app; after the apps when both are picked', async t => {
  const { post, calls, statuses } = await restoreRoute(t);
  assert.equal((await post({ sharedFolders: ['media'] })).status, 200);
  assert.deepEqual(calls, ['prepare media', 'swap media', 'discard 1']);
  assert.equal(statuses.at(-1)?.status, 'completed');
  assert.equal(statuses.at(-1)?.message, 'Selected shared folders restored.');

  calls.length = 0;
  assert.equal((await post({ appIds: ['qbittorrent'], sharedFolders: ['media'] })).status, 200);
  assert.deepEqual(calls, ['prepare media', 'apps qbittorrent', 'swap media', 'discard 1']);
  assert.equal(statuses.at(-1)?.message, 'Selected apps and shared folders restored.');
});

test('a shared folder that fails after the apps and the core rolls nothing back', async t => {
  const { post, calls, statuses } = await restoreRoute(t, { failShared: true });
  await post({ appIds: ['qbittorrent'], sharedFolders: ['media'] });
  assert.equal(statuses.at(-1)?.status, 'failed');
  assert.match(String(statuses.at(-1)?.message), /^The selected apps were restored, but the shared folder media was not restored and is as it was/);
  assert.ok(!calls.includes('rollback'));
});

test('an app that is back with its AI off is named also when a shared folder fails after it', async t => {
  for (const failShared of [false, true]) {
    const { post, statuses } = await restoreRoute(t, { failShared, aiOff: 'open-webui' });
    await post({ appIds: ['qbittorrent'], sharedFolders: ['media'] });
    assert.equal(statuses.at(-1)?.status, failShared ? 'failed' : 'completed');
    assert.deepEqual(statuses.at(-1)?.aiOff, ['open-webui']);
  }
});

test('a setup restore gives back every shared folder the set holds its own copy of, and none for a set made before', async t => {
  const { restore, calls, set, staging, addArchive, recovery } = await world(t);
  await mkdir(set, { recursive: true });
  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: ['qbittorrent'] }));
  assert.equal(JSON.stringify(await restore.restoreSetSharedFolders({ backupPath: set, passphrase: 'p' }, () => undefined)),
    JSON.stringify({ restored: [], notRestored: [] }));
  assert.deepEqual(calls, [], 'a set made before: its apps\' archives brought the folders back');

  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: ['qbittorrent'], sharedFolders: ['media'] }));
  await addArchive('youeye/shared/media/shared-media-1.tar.enc', {
    'shared-meta.json': { schema: 'youeye.backup.shared-meta.v1', group: 'media' },
    'incus/recovery.json': recovery(['ye-shared-media']),
  });
  assert.equal(JSON.stringify(await restore.restoreSetSharedFolders({ backupPath: set, passphrase: 'p' }, () => undefined)),
    JSON.stringify({ restored: ['media'], notRestored: [] }));
  assert.ok(calls.includes('decrypt shared-media-1.tar.enc') && calls.some(call => call.startsWith('swap media')), calls.join('\n'));
  assert.deepEqual(await readdir(path.join(staging, 'restore')), [], 'the copy is removed');
});

test('a setup restore goes on past a folder it can\'t restore and names it: no room, no readable copy, a failed swap', async t => {
  const media = async (world_: Awaited<ReturnType<typeof world>>, extra: string[] = []) => {
    await mkdir(world_.set, { recursive: true });
    await writeFile(path.join(world_.set, 'backup-set.json'), JSON.stringify({ schema: 'youeye.backup.set.v1', apps: [],
      sharedFolders: ['media', ...extra] }));
    await world_.addArchive('youeye/shared/media/shared-media-1.tar.enc', {
      'shared-meta.json': { schema: 'youeye.backup.shared-meta.v1', group: 'media' },
      'incus/recovery.json': world_.recovery(['ye-shared-media']),
    });
  };
  // A folder whose copy is damaged (it decrypts to something else) or missing, beside one that comes back.
  const damaged = await world(t);
  await media(damaged, ['books', 'photos']);
  await damaged.addArchive('youeye/shared/photos/shared-photos-1.tar.enc', { 'junk.json': {} });
  const events: Array<{ message?: string }> = [];
  assert.equal(JSON.stringify(await damaged.restore.restoreSetSharedFolders({ backupPath: damaged.set, passphrase: 'p' },
    (event: { message?: string }) => events.push(event))), JSON.stringify({ restored: ['media'],
    notRestored: [{ group: 'books', reason: 'no-copy' }, { group: 'photos', reason: 'no-copy' }] }));
  assert.ok(events.some(event => /shared folder books was not restored; restore it later from Settings → Backup/.test(event.message ?? '')));
  assert.deepEqual(await readdir(path.join(damaged.staging, 'restore')), [], 'no copy is left in staging');

  // No room on Data: nothing is decrypted or swapped.
  const full = await world(t);
  await media(full);
  assert.equal(JSON.stringify(await full.restore.restoreSetSharedFolders({ backupPath: full.set, passphrase: 'p' }, () => undefined,
    async () => 0)), JSON.stringify({ restored: [], notRestored: [{ group: 'media', reason: 'no-space' }] }));
  assert.ok(!full.calls.some(call => call.startsWith('decrypt') || call.startsWith('swap')), full.calls.join('\n'));

  // The swap fails: the folder is as the install made it, and the restore still returns.
  const failing = await world(t, { failSwap: true });
  await media(failing);
  assert.equal(JSON.stringify(await failing.restore.restoreSetSharedFolders({ backupPath: failing.set, passphrase: 'p' }, () => undefined)),
    JSON.stringify({ restored: [], notRestored: [{ group: 'media', reason: 'failed' }] }));
});
