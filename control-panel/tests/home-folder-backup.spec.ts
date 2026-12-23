import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as storagePlaces from '../src/lib/storage-places';
import { backupStoreRequest, storeBackupSet } from '../src/lib/backup/platform-backup';
import { SpineAPIError } from '../src/lib/spine/client';

// With the "Home folders" choice on, a backup set holds one copy of each person's Home (`youeye/home/<person>/`),
// kept Homes of removed people included, after the shared folders; its record and the drive's catalog say whose
// (`homeFolders`, `home_folders`). Off (or never chosen), and in a pre-restore backup, it holds none and the store
// request is as before, so an older Spine stores the set. Drive is held from its keeper while the Homes are copied.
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
    // Where Homes and shared folders are; no record on this machine unless a test makes one.
    if (/(^|\/)storage-places$/.test(name)) return storagePlaces;
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}

const encryption = { cipher: 'aes-256-cbc', kdf: 'pbkdf2', digest: 'sha256', iterations: 10000, mac: 'hmac-sha256-pbkdf2' };
const ADA = '0b6d3c1e-4a2f-4e8b-9c1d-2f3e4a5b6c7d';
const GONE = '0b6d3c1e-4a2f-4e8b-9c1d-2f3e4a5b6c7e';
const home = (person: string, username: string, uid: number) => ({ person, username, uid, name: `ye-home-${person}`, pool: 'default',
  limitBytes: 10 * 1024 ** 3, deleteWithPerson: false, usedBy: person === ADA ? ['youeye-drive'] : [] });
const HOMES = [home(ADA, 'ada', 20000), home(GONE, 'grace', 20001)];

async function fixture(t: test.TestContext, options: { homeFolders?: boolean; homes?: unknown[]; short?: string[]; listFails?: boolean } = {}) {
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'home-folder-backup-'));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  const state = { stored: [] as Array<Record<string, any>>, copied: [] as string[], heldWhileCopied: [] as number[], held: 0, setsAtStore: [] as string[][] };
  const sets = path.join(backupRoot, 'sets');
  const spineClient = {
    async getBackupConfig() { return { enabled: true, ...(options.homeFolders === undefined ? {} : { homeFolders: options.homeFolders }) }; },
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
    '@/lib/market/metadata': { listInstalledApps: async () => [] },
    './app-backup': { backupApp: async () => encryption },
    './core-backup': { backupCore: async () => encryption },
    '@/lib/spine/client': { spineClient, SpineAPIError: class extends Error {}, SpineTransportError: class extends Error {} },
    './workspace': { BACKUP_ROOT: backupRoot },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({ schema: 'youeye.backup.source.v1' }) },
    '@/lib/market/update-executor-lock': { AppUpdateExecutorLock: { acquire: () => ({ release() {} }) } },
    '@/lib/market/update-admission': { isAppUpdateReserved: () => false, isAppUpdateRunning: () => false },
    '@/lib/market/storage': { listSharedFolderVolumes: async () => [] },
    '@/lib/drive/homes': {
      listHomes: async () => { if (options.listFails) throw new Error('Could not list the Home folders'); return options.homes ?? HOMES; },
      homeUsage: async ({ person }: { person: string }) => person === ADA ? 3 * 1024 ** 3 : 0,
    },
    '@/lib/drive/constants': { DRIVE_CONTAINER: 'youeye-drive' },
    // Drive is held from its keeper (under its lock) while the Homes are copied.
    '@/lib/drive/keeper': {
      holdDrive: async () => {
        state.held++;
        return () => { state.held--; };
      },
    },
    './shared-backup': {
      sharedFolderSpaceShortfall: async (folder: { group: string }) =>
        options.short?.some(name => folder.group.includes(name)) ? `not enough free space on Data to copy ${folder.group}` : null,
    },
    './home-backup': {
      homeLabel: (h: { username: string }) => `the Home of ${h.username || 'a removed person'}`,
      backupHomeFolder: async (config: { home: { person: string }; targetPath: string }) => {
        state.copied.push(config.home.person);
        state.heldWhileCopied.push(state.held);
        await mkdir(path.join(config.targetPath, 'youeye', 'home', config.home.person), { recursive: true });
        await writeFile(path.join(config.targetPath, 'youeye', 'home', config.home.person, `home-${config.home.person}.tar.enc`), 'x');
        return encryption;
      },
    },
  });
  return { state, backup, sets };
}

test('on: the set holds every Home, a removed person\'s too, and says so in its record and the store request', async t => {
  const f = await fixture(t, { homeFolders: true });
  const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.deepEqual(f.state.copied, [ADA, GONE]);
  assert.deepEqual(f.state.heldWhileCopied, [1, 1], 'Drive is held from its keeper while the Homes are copied');
  assert.equal(f.state.held, 0, 'and let go after');
  assert.ok(f.state.setsAtStore[0].includes(`youeye/home/${ADA}`), 'the Home entry is in the set the drive gets');
  assert.equal(JSON.stringify(record.homeFolders), JSON.stringify([ADA, GONE]));
  assert.equal(JSON.stringify(f.state.stored[0].home_folders), JSON.stringify([ADA, GONE]));
  assert.equal(JSON.stringify(f.state.stored[0].shared_folders), '[]');
});

test('off, never chosen, or a pre-restore backup: no Home copy, and the store request is as before', async t => {
  for (const choice of [false, undefined]) {
    const f = await fixture(t, { homeFolders: choice });
    const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
    assert.deepEqual(f.state.copied, []);
    assert.equal(f.state.setsAtStore[0].some(entry => entry.startsWith('youeye/home')), false);
    assert.equal(record.homeFolders, undefined);
    assert.equal('home_folders' in f.state.stored[0], false, 'an older Spine stores the set');
    assert.equal(f.state.held, 0);
  }
  const before = await fixture(t, { homeFolders: true });
  const record = await before.backup.createPlatformBackup({ passphrase: 'a recovery key of length', reason: 'pre-restore' }, () => {});
  assert.deepEqual(before.state.copied, []);
  assert.equal(record.homeFolders, undefined);
});

test('a Home Data has no room for is skipped with its reason; the set completes with the others', async t => {
  const f = await fixture(t, { homeFolders: true, short: ['ada'] });
  const events: Array<{ message?: string }> = [];
  const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length' }, (event: { message?: string }) => events.push(event));
  assert.equal(record.status, 'completed');
  assert.deepEqual(f.state.copied, [GONE]);
  assert.equal(JSON.stringify(record.homeFolders), JSON.stringify([GONE]));
  assert.equal(JSON.stringify(record.skippedHomeFolders),
    JSON.stringify([{ person: ADA, reason: 'not enough free space on Data to copy the Home of ada' }]));
  assert.ok(events.some(event => /Skipping the Home of ada/.test(event.message ?? '')));
  const saved = JSON.parse(await readFile(path.join(f.sets, record.id, 'backup-set.json'), 'utf8'));
  assert.equal(JSON.stringify(saved.homeFolders), JSON.stringify([GONE]), 'the local record says it too');
});

test('a Home on storage that isn\'t connected is skipped with its reason, and a set left storing keeps its earlier copy', async t => {
  const away = { ...home(ADA, 'ada', 20000), pool: 'usb', available: false };
  const f = await fixture(t, { homeFolders: true, homes: [away, HOMES[1]] });
  const storing = 'backup-20261121T010203Z-0000aaaa';
  await mkdir(path.join(f.sets, storing), { recursive: true });
  await writeFile(path.join(f.sets, storing, 'backup-set.json'), JSON.stringify({ id: storing, status: 'completed', apps: [], homeFolders: [ADA] }));
  await writeFile(path.join(f.sets, `${storing}.storing`), '');
  const record = await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.deepEqual(f.state.copied, [GONE]);
  assert.equal(JSON.stringify(record.skippedHomeFolders), JSON.stringify([{ person: ADA, reason: "its storage isn't connected" }]));
  assert.ok((await readdir(f.sets)).includes(storing), 'the set with its copy is not cleaned up while the drive is away');
});

test('a set left storing is kept while the record of where Homes are can\'t be read', async t => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'home-places-')), 'storage-places.json');
  t.after(() => { delete process.env.YOUEYE_STORAGE_PLACES_PATH; return rm(path.dirname(file), { recursive: true, force: true }); });
  process.env.YOUEYE_STORAGE_PLACES_PATH = file;
  await writeFile(file, 'cut o');
  const f = await fixture(t, { homeFolders: false, homes: [] });
  const storing = 'backup-20261121T010203Z-0000aaaa';
  await mkdir(path.join(f.sets, storing), { recursive: true });
  await writeFile(path.join(f.sets, storing, 'backup-set.json'), JSON.stringify({ id: storing, status: 'completed', apps: [], homeFolders: [ADA] }));
  await writeFile(path.join(f.sets, `${storing}.storing`), '');
  await f.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.ok((await readdir(f.sets)).includes(storing));
});

test('a set left storing that holds a Home is superseded only by a set that holds it too, while the Home is on the box', async t => {
  const storing = 'backup-20261121T010203Z-0000aaaa';
  const leftStoring = async (sets: string, homes: string[]) => {
    await mkdir(path.join(sets, storing), { recursive: true });
    await writeFile(path.join(sets, storing, 'backup-set.json'), JSON.stringify({ id: storing, status: 'completed', apps: [], homeFolders: homes }));
    await writeFile(path.join(sets, `${storing}.storing`), '');
  };
  const off = await fixture(t, { homeFolders: false });
  await leftStoring(off.sets, [ADA]);
  await off.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.ok((await readdir(off.sets)).includes(storing), 'a set without the Home keeps the only copy of it');
  const unknown = await fixture(t, { homeFolders: false, listFails: true });
  await leftStoring(unknown.sets, [ADA]);
  await unknown.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.ok((await readdir(unknown.sets)).includes(storing), 'kept while the Homes on the box can\'t be read');
  const on = await fixture(t, { homeFolders: true });
  await leftStoring(on.sets, [ADA]);
  await on.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.deepEqual(await readdir(on.sets), [], 'a set with the Home supersedes it');
  const deleted = await fixture(t, { homeFolders: false, homes: [] });
  await leftStoring(deleted.sets, [ADA]);
  await deleted.backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' }, () => {});
  assert.deepEqual(await readdir(deleted.sets), [], 'a Home deleted since does not keep it for ever');
});

test('a Spine from before Homes were backed up stores the set without its Homes, and keeps the shared folders', async () => {
  const request = backupStoreRequest({ schema: 'youeye.backup.set.v1', id: 'backup-20261119T000000Z-0a1b2c3d', createdAt: '2026-11-19T00:00:00.000Z',
    status: 'completed', appCount: 0, apps: [], sharedFolders: ['media'], homeFolders: [ADA],
    source: { schema: 'youeye.backup.source.v1' } as never }, 'media-1', undefined, true);
  assert.deepEqual(request.home_folders, [ADA]);
  const bodies: Array<Record<string, unknown>> = [];
  await storeBackupSet(request, async body => {
    bodies.push(structuredClone(body) as unknown as Record<string, unknown>);
    if ('home_folders' in body) throw new SpineAPIError('invalid repository store request', 400);
  });
  assert.equal(bodies.length, 2);
  assert.equal('home_folders' in bodies[1], false);
  assert.deepEqual(bodies[1].shared_folders, ['media'], 'only the Homes go');
  // Older still: then the shared folders go too.
  const older: Array<Record<string, unknown>> = [];
  await storeBackupSet(request, async body => {
    older.push(structuredClone(body) as unknown as Record<string, unknown>);
    if ('home_folders' in body || 'shared_folders' in body) throw new SpineAPIError('invalid repository store request', 400);
  });
  assert.equal(older.length, 3);
  assert.equal('shared_folders' in older[2], false);
  // A set without Homes: the request and its retries are as before.
  const without = backupStoreRequest({ schema: 'youeye.backup.set.v1', id: 'backup-20261119T000000Z-0a1b2c3d', createdAt: '2026-11-19T00:00:00.000Z',
    status: 'completed', appCount: 0, apps: [], homeFolders: [], source: { schema: 'youeye.backup.source.v1' } as never }, 'media-1', undefined, true);
  assert.equal('home_folders' in without, false);
});

test('a Home\'s copy: Spine backs up its one volume with its meta, Drive frozen when it runs', async t => {
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'home-folder-copy-'));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  const started: Array<Record<string, any>> = [];
  let staged: Record<string, any> | null = null;
  const homes = load('src/lib/backup/home-backup.ts', {
    '@/lib/spine/client': { spineClient: {
      async startBackup(request: Record<string, any>) {
        started.push(request);
        staged = JSON.parse(await readFile(path.join(request.staging_dir, 'home-meta.json'), 'utf8'));
        return { status: 'started', backup_id: 'b1' };
      },
      async getBackupStatus() { return { backup_id: 'b1', status: 'completed', encryption }; },
    } },
    './workspace': { BACKUP_ROOT: backupRoot, BACKUP_STAGING_ROOT: path.join(backupRoot, '.staging'),
      runningContainers: async (names: string[]) => names },
  });
  // One real poll interval (2 s) before Spine's answer is read.
  const done = await homes.backupHomeFolder({ home: HOMES[0], targetPath: '/sets/b', useStoredPassphrase: true,
    sourceIdentity: { schema: 'youeye.backup.source.v1' } }, () => {});
  assert.equal(JSON.stringify(done), JSON.stringify(encryption));
  assert.equal(started.length, 1);
  const request = started[0];
  assert.equal(request.backup_type, 'home');
  assert.equal(request.home_person, ADA);
  assert.equal(request.shared_group, undefined);
  assert.equal(request.app_id, undefined);
  assert.equal(JSON.stringify(request.incus_volumes), JSON.stringify([{ pool: 'default', name: `ye-home-${ADA}` }]));
  assert.equal(JSON.stringify(request.incus_runtimes), '[]');
  assert.equal(JSON.stringify(request.containers), '["youeye-drive"]');
  assert.equal(staged?.schema, 'youeye.backup.home-meta.v1');
  assert.equal(staged?.person, ADA);
  assert.equal(staged?.uid, 20000, 'the owner uid goes with the copy, for the restore\'s check');
  assert.equal(staged?.username, 'ada');
  assert.deepEqual(await readdir(path.join(backupRoot, '.staging', 'create')), [], 'the staging is removed');
  assert.equal(homes.homeLabel({ person: GONE, username: '' }), 'the Home of a removed person');
});

test('the Home folders switch is its own choice: the schedule keeps it, and only true or false is one', async () => {
  const state: { config: Record<string, any> } = { config: {
    enabled: true, mediaId: 'drive-1', recoveryKeyStored: true, selectedApps: [], sharedFolders: true, homeFolders: true,
    schedule: { core: { frequency: 'daily', retention: 7, time: '03:00' }, defaultApp: { frequency: 'daily', retention: 7 }, overrides: {} },
  } };
  const config = { updateBackupConfig: async (change: (current: Record<string, any>) => Record<string, any> | null) => {
    const next = await change(structuredClone(state.config));
    if (next) state.config = next;
    return next;
  } };
  const nextServer = { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ status: init?.status ?? 200, body }) } };
  const route = load('src/app/api/backup/media/route.ts', {
    'next/server': nextServer,
    '@/lib/auth': { getSession: async () => ({ isAdmin: true }), verifyCSRFToken: async () => true },
    '@/lib/spine/client': { spineClient: { storeBackupRecoveryKey: async () => ({}) } },
    '@/lib/backup/backup-config': config,
    '@/lib/backup/drive-recovery-list': {},
  });
  const post = (body: unknown) => route.POST({ headers: new Headers(), json: async () => body });
  assert.equal((await post({ action: 'home-folders', enabled: false })).status, 200);
  assert.equal(state.config.homeFolders, false);
  assert.equal(state.config.sharedFolders, true, 'the shared folders choice is its own');
  assert.equal(state.config.schedule.core.time, '03:00', 'the switch keeps the schedule');
  assert.equal((await post({ action: 'home-folders', enabled: true })).status, 200);
  await post({ action: 'schedule', mediaId: 'drive-1', passphrase: 'a recovery key of length', appIds: [], appFrequencies: {}, frequency: 'weekly', time: '04:00' });
  assert.equal(state.config.homeFolders, true, 'saving the schedule keeps the choice');
  assert.equal(state.config.schedule.core.frequency, 'weekly');
  assert.equal((await post({ action: 'home-folders', enabled: 'yes' })).status, 400, 'only true or false is a choice');
  assert.equal(state.config.homeFolders, true);
});

test('a config an older Spine wrote lost the Home folders choice: the Control Panel\'s copy puts it back, an "off" too', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'home-folder-choice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state: { config: Record<string, any>; writes: number } = { config: { enabled: true, homeFolders: true }, writes: 0 };
  const spineClient = {
    async getBackupConfig() { return structuredClone(state.config); },
    async setBackupConfig(config: Record<string, any>) { state.writes++; state.config = structuredClone(config); return { status: 'saved' }; },
  };
  const config = load('src/lib/backup/backup-config.ts', { '@/lib/spine/client': { spineClient } });
  config.setHomeFolderChoiceFile(path.join(dir, 'backup-home-folders.json'));
  assert.equal(await config.homeFolderChoiceCopy(), null, 'no copy before a choice is written');

  // The owner's switch (any writer of a config that holds the choice) keeps the copy.
  await config.updateBackupConfig((current: Record<string, any>) => ({ ...current, homeFolders: true }));
  assert.equal(await config.homeFolderChoiceCopy(), true);
  // The box falls back to a Spine that drops the field; after the next update the choice comes back.
  delete state.config.homeFolders;
  assert.equal(await config.restoreHomeFolderChoice(), true);
  assert.equal(state.config.homeFolders, true, 'the choice is back in Spine\'s config');
  // An "off" comes back as off, never on.
  await config.updateBackupConfig((current: Record<string, any>) => ({ ...current, homeFolders: false }));
  delete state.config.homeFolders;
  assert.equal(await config.restoreHomeFolderChoice(), false);
  assert.equal(state.config.homeFolders, false);
  // A choice Spine has is the one in force, and nothing is written for it.
  const writes = state.writes;
  assert.equal(await config.restoreHomeFolderChoice(), false);
  assert.equal(state.writes, writes);
  // Never chosen on this box: off, and nothing is written.
  config.setHomeFolderChoiceFile(path.join(dir, 'none.json'));
  delete state.config.homeFolders;
  assert.equal(await config.restoreHomeFolderChoice(), false);
  assert.equal('homeFolders' in state.config, false);
  assert.equal(state.writes, writes);
});

test('a backup whose config lost the choice asks for the kept copy before it leaves the Homes out', async t => {
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'home-folder-backup-copy-'));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  let asked = 0;
  const copied: string[] = [];
  const backup = load('src/lib/backup/platform-backup.ts', {
    '@/lib/market/metadata': { listInstalledApps: async () => [] },
    './app-backup': { backupApp: async () => encryption },
    './core-backup': { backupCore: async () => encryption },
    '@/lib/spine/client': { spineClient: { async getBackupConfig() { return { enabled: true }; }, async storeBackupSet() {} },
      SpineAPIError: class extends Error {}, SpineTransportError: class extends Error {} },
    './workspace': { BACKUP_ROOT: backupRoot },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({ schema: 'youeye.backup.source.v1' }) },
    '@/lib/market/update-executor-lock': { AppUpdateExecutorLock: { acquire: () => ({ release() {} }) } },
    '@/lib/market/update-admission': { isAppUpdateReserved: () => false, isAppUpdateRunning: () => false },
    '@/lib/market/storage': { listSharedFolderVolumes: async () => [] },
    './backup-config': { restoreHomeFolderChoice: async () => { asked++; return true; } },
    '@/lib/drive/homes': { listHomes: async () => [HOMES[0]], homeUsage: async () => 0 },
    '@/lib/drive/keeper': { holdDrive: async () => () => {} },
    './shared-backup': { sharedFolderSpaceShortfall: async () => null },
    './home-backup': {
      homeLabel: () => 'the Home of ada',
      backupHomeFolder: async (config: { home: { person: string }; targetPath: string }) => {
        copied.push(config.home.person);
        await mkdir(path.join(config.targetPath, 'youeye', 'home', config.home.person), { recursive: true });
        await writeFile(path.join(config.targetPath, 'youeye', 'home', config.home.person, 'home.tar.enc'), 'x');
        return encryption;
      },
    },
  });
  await backup.createPlatformBackup({ selectedAppIds: [], includeCore: false, passphrase: 'a recovery key of length', mediaId: 'drive-1', reason: 'manual' });
  assert.equal(asked, 1);
  assert.deepEqual(copied, [ADA]);
});
