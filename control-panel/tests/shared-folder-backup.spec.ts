import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as storagePlaces from '../src/lib/storage-places';

// With the "Shared folders" choice on, a backup set holds one copy of each shared folder (`youeye/shared/<group>/`)
// after the apps, and its record and the drive's catalog say which (`sharedFolders`, `shared_folders`). Off, and in
// a pre-restore backup, it holds none and says so (an empty list, never absent). A folder Data has no room to copy is
// left out with its reason and the set still completes.
// While a folder is copied, the apps that mount it are held (no update, removal, restore or device change of them);
// the app inventory is not, so installs and removals of other apps go on. A restore and a folder delete are kept out
// by the backup operation lock the whole set holds (shared-folders.spec.ts).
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
    // Drive's keeper hold (taken under its lock while a folder Drive mounts is copied).
    if (name === '@/lib/drive/keeper') return { holdDrive: async () => () => undefined };
    // Where Homes and shared folders are; no record on this machine unless a test makes one.
    if (/(^|\/)storage-places$/.test(name)) return storagePlaces;
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}

const encryption = { cipher: 'aes-256-cbc', kdf: 'pbkdf2', digest: 'sha256', iterations: 10000, mac: 'hmac-sha256-pbkdf2' };
const QBITTORRENT = { appId: 'qbittorrent', containers: [{ name: 'main', containerName: 'app-qbittorrent' }],
  storageVolumes: [{ pool: 'default', name: 'ye-shared-media', sharedGroup: 'media', containerName: 'app-qbittorrent' }] };
const MEDIA = { group: 'media', pool: 'default', name: 'ye-shared-media', usedBy: ['app-qbittorrent', 'app-jellyfin'], sizeBytes: 5 * 1024 ** 3 };
const BOOKS = { group: 'books', pool: 'default', name: 'ye-shared-books', usedBy: [], sizeBytes: 0 };

async function fixture(t: test.TestContext, options: { sharedFolders?: boolean; folders?: unknown[]; short?: string[] } = {}) {
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'shared-folder-backup-'));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  const state = { stored: [] as Array<Record<string, any>>, copied: [] as string[], setsAtStore: [] as string[][] };
  const sets = path.join(backupRoot, 'sets');
  const spineClient = {
    async getBackupConfig() { return { enabled: true, ...(options.sharedFolders === undefined ? {} : { sharedFolders: options.sharedFolders }) }; },
    async storeBackupSet(request: Record<string, any>) {
      state.stored.push(structuredClone(request));
      const tree: string[] = [];
      const walk = async (dir: string, prefix: string) => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          tree.push(`${prefix}${entry.name}`);
          if (entry.isDirectory()) await walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
        }
      };
      await walk(path.join(sets, request.backup_id), '');
      state.setsAtStore.push(tree);
    },
  };
  const backup = load('src/lib/backup/platform-backup.ts', {
    '@/lib/market/metadata': { listInstalledApps: async () => [QBITTORRENT] },
    '@/lib/market/types': {},
    './app-backup': { backupApp: async () => encryption },
    './core-backup': { backupCore: async () => encryption },
    '@/lib/spine/client': { spineClient, SpineAPIError: class extends Error {}, SpineTransportError: class extends Error {} },
    './workspace': { BACKUP_ROOT: backupRoot },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({ schema: 'youeye.backup.source.v1' }) },
    '@/lib/market/update-executor-lock': { AppUpdateExecutorLock: { acquire: () => ({ release() {} }) } },
    '@/lib/market/update-admission': { isAppUpdateReserved: () => false, isAppUpdateRunning: () => false },
    '@/lib/market/storage': { listSharedFolderVolumes: async () => options.folders ?? [MEDIA] },
    './shared-backup': {
      sharedFolderApps: () => [],
      sharedFolderSpaceShortfall: async (folder: { group: string }) => options.short?.includes(folder.group) ? `not enough free space on Data to copy ${folder.group}` : null,
      backupSharedFolder: async (config: { folder: { group: string }; targetPath: string }) => {
        state.copied.push(config.folder.group);
        await mkdir(path.join(config.targetPath, 'youeye', 'shared', config.folder.group), { recursive: true });
        await writeFile(path.join(config.targetPath, 'youeye', 'shared', config.folder.group, `shared-${config.folder.group}.tar.enc`), 'x');
        return encryption;
      },
    },
  });
  return { state, backup, sets };
}

test('on: the set holds youeye/shared/media/ and says so in its record and the store request', async t => {
  const f = await fixture(t, { sharedFolders: true });
  const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.deepEqual(f.state.copied, ['media']);
  assert.ok(f.state.setsAtStore[0].includes('youeye/shared/media'), 'the shared entry is in the set the drive gets');
  assert.equal(JSON.stringify(record.sharedFolders), '["media"]');
  assert.equal(JSON.stringify(f.state.stored[0].shared_folders), '["media"]');
  assert.equal(JSON.stringify(f.state.stored[0].apps), '["qbittorrent"]');
});

test('off or not decided: no shared entry, and an empty list rather than none', async t => {
  for (const choice of [false, undefined]) {
    const f = await fixture(t, { sharedFolders: choice });
    const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
    assert.deepEqual(f.state.copied, []);
    assert.equal(f.state.setsAtStore[0].some(entry => entry.startsWith('youeye/shared')), false);
    assert.equal(JSON.stringify(record.sharedFolders), '[]');
    assert.equal(JSON.stringify(f.state.stored[0].shared_folders), '[]');
  }
});

test('a pre-restore backup never holds a shared folder', async t => {
  const f = await fixture(t, { sharedFolders: true });
  const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', reason: 'pre-restore' }, () => {});
  assert.deepEqual(f.state.copied, []);
  assert.equal(JSON.stringify(record.sharedFolders), '[]');
});

test('a folder Data has no room for is skipped with its reason; the set completes with the others', async t => {
  const f = await fixture(t, { sharedFolders: true, folders: [BOOKS, MEDIA], short: ['media'] });
  const events: Array<{ message?: string }> = [];
  const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length' }, (event: { message?: string }) => events.push(event));
  assert.equal(record.status, 'completed');
  assert.deepEqual(f.state.copied, ['books']);
  assert.equal(JSON.stringify(record.sharedFolders), '["books"]');
  assert.equal(JSON.stringify(record.skippedSharedFolders), JSON.stringify([{ name: 'media', reason: 'not enough free space on Data to copy media' }]));
  assert.ok(events.some(event => /Skipping the shared folder media/.test(event.message ?? '')));
  const saved = JSON.parse(await readFile(path.join(f.sets, record.id, 'backup-set.json'), 'utf8'));
  assert.equal(JSON.stringify(saved.skippedSharedFolders), JSON.stringify(record.skippedSharedFolders), 'the local record says it too');
});

test('a folder on storage that isn\'t connected is skipped with its reason, and a set left storing keeps its earlier copy', async t => {
  const f = await fixture(t, { sharedFolders: true, folders: [BOOKS, { ...MEDIA, pool: 'usb', usedBy: [], sizeBytes: null, available: false }] });
  const storing = 'backup-20261121T010203Z-0000aaaa';
  await mkdir(path.join(f.sets, storing), { recursive: true });
  await writeFile(path.join(f.sets, storing, 'backup-set.json'), JSON.stringify({ id: storing, status: 'completed', apps: ['qbittorrent'], sharedFolders: ['media'] }));
  await writeFile(path.join(f.sets, `${storing}.storing`), '');
  const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.equal(record.status, 'completed');
  assert.deepEqual(f.state.copied, ['books']);
  assert.equal(JSON.stringify(record.skippedSharedFolders), JSON.stringify([{ name: 'media', reason: "its storage isn't connected" }]));
  assert.ok((await readdir(f.sets)).includes(storing), 'the only copy of media is not cleaned up while its drive is away');
});

test('a set left storing that holds a shared folder is superseded only by a set that holds it too', async t => {
  const f = await fixture(t, { sharedFolders: false });
  const storing = 'backup-20261121T010203Z-0000aaaa';
  await mkdir(path.join(f.sets, storing), { recursive: true });
  await writeFile(path.join(f.sets, storing, 'backup-set.json'), JSON.stringify({ id: storing, status: 'completed', apps: ['qbittorrent'], sharedFolders: ['media'] }));
  await writeFile(path.join(f.sets, `${storing}.storing`), '');
  await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.ok((await readdir(f.sets)).includes(storing), 'a set without media keeps the only copy of media');
  const on = await fixture(t, { sharedFolders: true });
  await mkdir(path.join(on.sets, storing), { recursive: true });
  await writeFile(path.join(on.sets, storing, 'backup-set.json'), JSON.stringify({ id: storing, status: 'completed', apps: ['qbittorrent'], sharedFolders: ['media'] }));
  await writeFile(path.join(on.sets, `${storing}.storing`), '');
  await on.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.deepEqual(await readdir(on.sets), [], 'a set with media supersedes it');
});

test('a shared folder\'s copy: Spine backs up its one volume, the running apps on it frozen', async t => {
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'shared-folder-copy-'));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  const started: Array<Record<string, any>> = [];
  const held: string[][] = [];
  let staged: Record<string, any> | null = null;
  const shared = load('src/lib/backup/shared-backup.ts', {
    '@/lib/spine/client': { spineClient: {
      async startBackup(request: Record<string, any>) {
        started.push(request);
        staged = JSON.parse(await readFile(path.join(request.staging_dir, 'shared-meta.json'), 'utf8'));
        return { status: 'started', backup_id: 'b1' };
      },
      async getBackupStatus() { return { backup_id: 'b1', status: 'completed', encryption }; },
    } },
    // It holds only the apps on the folder, never the inventory: an install or a removal of another app goes on.
    '@/lib/market/update-admission': { withAppLifecycles: (apps: string[], work: () => unknown) => { held.push(apps); return work(); } },
    './admission': { runWithBackupAdmission: (work: () => unknown, admit: (w: () => unknown) => unknown) => admit(work) },
    './workspace': { BACKUP_ROOT: backupRoot, BACKUP_STAGING_ROOT: path.join(backupRoot, '.staging'),
      runningContainers: async (names: string[]) => names.filter(name => name !== 'app-jellyfin') },
  });
  // One real poll interval (2 s) before Spine's answer is read.
  const done = await shared.backupSharedFolder({ folder: MEDIA, installed: [QBITTORRENT], targetPath: '/sets/b', useStoredPassphrase: true,
    sourceIdentity: { schema: 'youeye.backup.source.v1' } }, () => {});
  assert.equal(JSON.stringify(done), JSON.stringify(encryption));
  assert.equal(started.length, 1);
  const request = started[0];
  assert.equal(request.backup_type, 'shared');
  assert.equal(request.shared_group, 'media');
  assert.equal(request.app_id, undefined);
  assert.equal(JSON.stringify(request.incus_volumes), '[{"pool":"default","name":"ye-shared-media"}]');
  assert.equal(JSON.stringify(request.incus_runtimes), '[]');
  assert.equal(JSON.stringify(request.containers), '["app-qbittorrent"]', 'running apps that mount it are frozen; a stopped one is not');
  assert.equal(staged?.schema, 'youeye.backup.shared-meta.v1');
  assert.equal(JSON.stringify(staged?.apps), '["qbittorrent"]');
  assert.equal(JSON.stringify(held), '[["qbittorrent"]]', 'the apps on the folder are held while it is copied');
  assert.deepEqual(await readdir(path.join(backupRoot, '.staging', 'create')), [], 'the staging is removed');
});

test('Data needs room for about three copies of a folder and a margin', async () => {
  const shared = load('src/lib/backup/shared-backup.ts', {
    '@/lib/spine/client': { spineClient: {} },
    '@/lib/market/update-admission': { withAppInventory: () => undefined },
    './admission': { runWithBackupAdmission: () => undefined },
    './workspace': { BACKUP_ROOT: '/', BACKUP_STAGING_ROOT: '/.staging', runningContainers: async () => [] },
  });
  const gib = 1024 ** 3;
  // 5 GiB on disk: its gzip export a tenth more, three times, and a margin: 17.5 GiB.
  assert.equal(await shared.sharedFolderSpaceShortfall({ group: 'media', sizeBytes: 5 * gib }, async () => 17.5 * gib), null);
  assert.match(String(await shared.sharedFolderSpaceShortfall({ group: 'media', sizeBytes: 5 * gib }, async () => 17.5 * gib - 1)),
    /not enough free space on Data to copy media \(needs about 17\.5 GB, 17\.4 GB free\)/);
  assert.equal(await shared.sharedFolderSpaceShortfall({ group: 'media', sizeBytes: null }, async () => 0), null, 'a size Incus can\'t say is tried');
});
