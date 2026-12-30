import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

// The "Shared folders" backup choice: absent means not decided (reads as off). While it is absent, a recovery point
// made before shared folders had their own entry that lists an app mounting a shared folder here (every such point
// copied the folder) turns it on. Points this release makes always carry the field, so they never do; nor does a
// box with no drive. A written value is never changed by the rule, and every other writer of the config keeps it.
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

const QBITTORRENT = { appId: 'qbittorrent', containers: [], storageVolumes: [{ pool: 'default', name: 'ye-shared-media', sharedGroup: 'media' }] };
const MEMOS = { appId: 'memos', containers: [], storageVolumes: [{ pool: 'default', name: 'ye-memos-app-data' }] };

async function fixture(t: test.TestContext, options: { installed?: unknown[]; catalog?: Record<string, unknown[]>; config?: Record<string, unknown> } = {}) {
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'shared-folder-choice-'));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  const state = {
    config: { enabled: false, ...options.config } as Record<string, any>,
    saved: [] as Array<Record<string, any>>,
    catalogReads: [] as string[],
    media: Object.keys(options.catalog ?? {}).map(id => ({ id, device: '/dev/sdb', size_bytes: 1, state: 'ready' })),
  };
  const spineClient = {
    async getBackupConfig() { return structuredClone(state.config); },
    async setBackupConfig(config: Record<string, any>) { state.saved.push(config); state.config = structuredClone(config); return { status: 'saved' }; },
    async getBackupMedia() { return { media: state.media }; },
    async getExternalRecoveryPoints(id: string) { state.catalogReads.push(id); return { recovery_points: options.catalog?.[id] ?? [] }; },
  };
  const client = { spineClient };
  const config = load('src/lib/backup/backup-config.ts', { '@/lib/spine/client': client });
  const rule = load('src/lib/backup/shared-folder-choice.ts', {
    '@/lib/market/metadata': { listInstalledApps: async () => options.installed ?? [QBITTORRENT, MEMOS] },
    '@/lib/spine/client': client,
    './backup-config': config,
    './workspace': { BACKUP_ROOT: backupRoot },
  });
  rule.resetSharedFolderRule();
  t.after(() => rule.resetSharedFolderRule());
  const localSet = async (id: string, record: Record<string, unknown>) => {
    await mkdir(path.join(backupRoot, 'sets', id), { recursive: true });
    await writeFile(path.join(backupRoot, 'sets', id, 'backup-set.json'), JSON.stringify({ id, status: 'completed', ...record }));
  };
  return { state, rule, config, spineClient, localSet };
}

const oldPoint = (apps: string[]) => ({ backup_id: 'backup-20261120T030000Z-0000abcd', created_at: '2026-11-20T03:00:00Z', apps });

test('an old recovery point with qBittorrent on the drive turns the choice on', async t => {
  const f = await fixture(t, { catalog: { 'drive-1': [oldPoint(['memos']), oldPoint(['memos', 'qbittorrent'])] } });
  assert.equal(await f.rule.applySharedFolderRule(), true);
  assert.equal(f.state.config.sharedFolders, true);
  assert.equal(f.state.saved.length, 1);
  assert.equal(f.state.saved[0].enabled, false, 'the rest of the config is kept');
});

test('a local completed set made before the change turns it on too', async t => {
  const f = await fixture(t);
  await f.localSet('backup-20261120T030000Z-0000abcd', { apps: ['qbittorrent'] });
  assert.equal(await f.rule.applySharedFolderRule({ media: [] }), true);
  assert.equal(f.state.config.sharedFolders, true);
});

test('only new points, points without a shared-folder app, or no drive leave it absent', async t => {
  // New points carry the field (empty when the choice was off), so they are never evidence.
  const fresh = await fixture(t, { catalog: { 'drive-1': [{ ...oldPoint(['qbittorrent']), shared_folders: [] }, oldPoint(['memos'])] } });
  await fresh.localSet('backup-20261201T030000Z-0000abcd', { apps: ['qbittorrent'], sharedFolders: [] });
  assert.equal(await fresh.rule.applySharedFolderRule(), false);
  assert.equal(fresh.state.saved.length, 0);
  assert.equal('sharedFolders' in fresh.state.config, false);
  // A catalog entry written by an older Spine says null: made before the change.
  const nulled = await fixture(t, { catalog: { 'drive-1': [{ ...oldPoint(['qbittorrent']), shared_folders: null }] } });
  assert.equal(await nulled.rule.applySharedFolderRule(), true);
  // No drive and no local set: nothing to decide on.
  const none = await fixture(t);
  assert.equal(await none.rule.applySharedFolderRule(), false);
  assert.equal(none.state.saved.length, 0);
  // No app here mounts a shared folder: an old point with an app of the same name decides nothing.
  const unshared = await fixture(t, { installed: [MEMOS], catalog: { 'drive-1': [oldPoint(['qbittorrent', 'memos'])] } });
  assert.equal(await unshared.rule.applySharedFolderRule(), false);
  assert.deepEqual(unshared.state.catalogReads, [], 'with no app on a shared folder the drives are not read');
});

test('a written value is never changed by the rule', async t => {
  for (const value of [false, true]) {
    const f = await fixture(t, { config: { sharedFolders: value }, catalog: { 'drive-1': [oldPoint(['qbittorrent'])] } });
    assert.equal(await f.rule.applySharedFolderRule(), false);
    assert.equal(f.state.saved.length, 0);
    assert.equal(f.state.config.sharedFolders, value);
  }
});

test('each drive is read once per start, again when forced before a scheduled backup', async t => {
  const f = await fixture(t, { catalog: { 'drive-1': [oldPoint(['memos'])] } });
  await f.rule.applySharedFolderRule();
  await f.rule.applySharedFolderRule();
  assert.deepEqual(f.state.catalogReads, ['drive-1']);
  await f.rule.applySharedFolderRule({ force: true });
  assert.deepEqual(f.state.catalogReads, ['drive-1', 'drive-1']);
});

test('the schedule action and a scheduled run keep the choice', async t => {
  const f = await fixture(t, { config: {
    enabled: true, mediaId: 'drive-1', recoveryKeyStored: true, selectedApps: [], sharedFolders: false,
    schedule: { core: { frequency: 'daily', retention: 7, time: '03:00' }, defaultApp: { frequency: 'daily', retention: 7 }, overrides: {} },
  } });
  const nextServer = {
    NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ status: init?.status ?? 200, body }) },
  };
  class Response { constructor(readonly body: string, readonly init: { status: number }) {} get status() { return this.init.status; } }
  (globalThis as any).Response ??= Response;
  const route = load('src/app/api/backup/media/route.ts', {
    'next/server': nextServer,
    '@/lib/auth': { getSession: async () => ({ isAdmin: true }), verifyCSRFToken: async () => true },
    '@/lib/spine/client': { spineClient: { ...f.spineClient, storeBackupRecoveryKey: async () => ({}) } },
    '@/lib/backup/backup-config': f.config,
    '@/lib/backup/drive-recovery-list': {},
  });
  const post = (body: unknown) => route.POST({ headers: new Headers(), json: async () => body });
  const saved = await post({ action: 'schedule', mediaId: 'drive-1', passphrase: 'a recovery key of length', appIds: ['memos'], appFrequencies: { memos: 'daily' }, frequency: 'weekly', time: '04:00' });
  assert.equal(saved.status, 200);
  assert.equal(f.state.config.sharedFolders, false, 'saving the schedule keeps the choice');
  assert.equal(f.state.config.schedule.core.frequency, 'weekly');
  assert.equal((await post({ action: 'shared-folders', enabled: true })).status, 200);
  assert.equal(f.state.config.sharedFolders, true);
  assert.equal(f.state.config.schedule.core.frequency, 'weekly', 'the switch keeps the schedule');
  await post({ action: 'schedule', enabled: false });
  assert.equal(f.state.config.enabled, false);
  assert.equal(f.state.config.sharedFolders, true, 'turning automatic backups off keeps the choice');
  assert.equal((await post({ action: 'shared-folders', enabled: 'yes' })).status, 400, 'only true or false is a choice');

  // A scheduled run records its result on the config as it is then: the owner turning the choice off during the
  // backup is kept.
  await post({ action: 'schedule', mediaId: 'drive-1', passphrase: 'a recovery key of length', appIds: ['memos'], appFrequencies: { memos: 'daily' }, frequency: 'daily', time: '03:00' });
  const ruleCalls: unknown[] = [];
  const scheduler = load('src/lib/backup/scheduler.ts', {
    './platform-backup': { createPlatformBackup: async () => { await post({ action: 'shared-folders', enabled: false }); return {}; } },
    '@/lib/spine/client': { spineClient: { ...f.spineClient, getBackupMedia: async () => ({ media: [{ id: 'drive-1', state: 'ready' }] }) } },
    './backup-config': f.config,
    '@/lib/market/metadata': { listInstalledApps: async () => [{ appId: 'memos' }] },
    './shared-folder-choice': { applySharedFolderRule: async (options: unknown) => { ruleCalls.push(options); return false; } },
    '@/lib/health/notification-bridge': { sendNotificationToUI: async () => {} },
  });
  const due = new Date('2026-12-02T12:00:00Z');
  due.setHours(3, 5, 0, 0);
  await scheduler.checkScheduledBackup(due);
  assert.equal(f.state.config.schedule.core.last_run, due.toISOString(), 'the run was recorded');
  assert.equal(f.state.config.sharedFolders, false, 'and the choice saved during it was kept');
  assert.equal(JSON.stringify(ruleCalls), JSON.stringify([{ media: [{ id: 'drive-1', state: 'ready' }], force: true }]),
    'the rule reads the drive again before a scheduled backup');
});
