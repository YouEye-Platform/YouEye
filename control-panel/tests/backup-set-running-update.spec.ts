import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

// An app update holds its app from the start, and downloads the new images for minutes before it writes its journal
// record (so the app is not "reserved" yet). An automatic update runs at night, when scheduled backups run too. A
// backup set that starts then must not fail on that app's lock: the core archive (which holds every installed app)
// waits for the update to end; an app whose update starts after the core archive is backed up after the others. An
// update still running after an hour fails the set before anything is made, or leaves its app out with the reason.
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

const encryption = { cipher: 'aes-256-cbc', kdf: 'pbkdf2', digest: 'sha256', iterations: 10000, mac: 'hmac-sha256-pbkdf2' };
const admission = load('src/lib/backup/admission.ts', {});

interface Options {
  /** When memos' update takes the app: before the set starts, right after the core archive (the owner's update), or
   * between the set's look at memos and its lock. */
  starts?: 'before' | 'after-core' | 'at-lock';
  /** The update ends after this many of the set's waits (5 s each); Infinity: it never ends. */
  endsAfterPolls?: number;
  /** The update ends waiting for recovery (its journal record reserves the app). */
  endsReserved?: boolean;
  sharedFolders?: boolean;
  /** What Spine answers to the store. */
  storeAnswer?: Record<string, unknown>;
}

async function fixture(t: test.TestContext, options: Options = {}) {
  const backupRoot = await mkdtemp(path.join(tmpdir(), 'backup-set-update-'));
  t.after(() => rm(backupRoot, { recursive: true, force: true }));
  let clock = Date.parse('2026-12-04T03:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  const starts = options.starts ?? 'before';
  const state = {
    updating: new Set<string>(starts === 'before' ? ['memos'] : []),
    reserved: new Set<string>(),
    archives: [] as string[],
    shared: [] as string[],
    polls: 0,
    stored: [] as Array<Record<string, any>>,
    messages: [] as string[],
  };
  const endsAfter = options.endsAfterPolls ?? 3;
  // The set's 5-second wait: the update moves on with the clock.
  const sleep = async (ms: number) => {
    clock += ms;
    state.polls++;
    if (state.polls >= endsAfter && state.updating.delete('memos') && options.endsReserved) state.reserved.add('memos');
  };
  // An archive as it ends against a held app: the admission's retries, then the lock's error. Never started.
  const lifecycleBusy = () => Object.assign(new Error('App update executor lock is busy'), { name: 'AppUpdateExecutorLockBusyError' });
  const archive = (name: string, holds: string[]) => admission.runWithBackupAdmission(async () => {
    state.archives.push(name);
    if (name === 'core' && starts === 'after-core') state.updating.add('memos');
    return encryption;
  }, async (work: () => Promise<unknown>) => {
    if (starts === 'at-lock' && name === 'memos' && !state.archives.includes('memos') && state.polls === 0) state.updating.add('memos');
    if (holds.some(appId => state.updating.has(appId))) throw lifecycleBusy();
    return work();
  }, { attempts: 2, pause: async () => {} });
  const spineClient = {
    async storeBackupSet(request: Record<string, any>) { state.stored.push(request); return options.storeAnswer; },
    async getBackupConfig() { return { sharedFolders: options.sharedFolders === true }; },
  };
  const installed = [
    { appId: 'memos', storageVolumes: [{ sharedGroup: 'media' }] },
    { appId: 'photos' },
  ];
  const backup = load('src/lib/backup/platform-backup.ts', {
    'node:timers/promises': { setTimeout: sleep },
    '@/lib/market/metadata': { listInstalledApps: async () => installed },
    './app-backup': { backupApp: async (config: { appId: string }) => archive(config.appId, [config.appId]) },
    // The core archive holds every installed app (core-backup.ts).
    './core-backup': { backupCore: async () => archive('core', ['memos', 'photos']) },
    '@/lib/spine/client': { spineClient, SpineAPIError: class extends Error {}, SpineTransportError: class extends Error {} },
    './workspace': { BACKUP_ROOT: backupRoot },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({ schema: 'youeye.backup.source.v1' }) },
    '@/lib/market/update-executor-lock': { AppUpdateExecutorLock: { acquire: () => ({ release() {} }) } },
    '@/lib/market/update-admission': {
      isAppUpdateReserved: (appId: string) => state.reserved.has(appId),
      isAppUpdateRunning: (appId: string) => state.updating.has(appId),
    },
    '@/lib/market/storage': { listSharedFolderVolumes: async () => [{ group: 'media' }] },
    './shared-backup': {
      sharedFolderSpaceShortfall: async () => null,
      sharedFolderApps: (group: string) => installed.filter(app => app.storageVolumes?.some(volume => volume.sharedGroup === group)).map(app => app.appId),
      backupSharedFolder: async (config: { folder: { group: string } }) => {
        const result = await archive(`shared-${config.folder.group}`, ['memos']);
        state.shared.push(config.folder.group);
        return result;
      },
    },
  });
  const create = () => backup.createPlatformBackup({ passphrase: 'a recovery key of length', mediaId: 'drive-1' },
    (event: { message: string }) => state.messages.push(event.message));
  return { state, create, sets: path.join(backupRoot, 'sets') };
}

test('a set that starts while an app update downloads waits for it, then backs up everything', async t => {
  const f = await fixture(t);
  const record = await f.create();
  assert.equal(record.status, 'completed', 'the set does not fail on the updating app\'s lock');
  assert.deepEqual(f.state.archives, ['core', 'memos', 'photos']);
  assert.equal(f.state.polls, 3, 'the core archive waited for the update');
  assert.deepEqual(record.apps, ['memos', 'photos']);
  assert.equal(record.skippedApps, undefined);
  assert.deepEqual(f.state.stored[0].apps, ['memos', 'photos'], 'the drive gets the whole set');
  assert.ok(f.state.messages.includes('Waiting for the update of memos to end before backing up'));
});

test('a stored set says why old automatic backups stay on the drive', async t => {
  const reason = 'Older automatic backups could not be removed from the drive: the drive has errors';
  const f = await fixture(t, { storeAnswer: { status: 'verified', retention_error: reason } });
  const record = await f.create();
  assert.equal(record.status, 'completed');
  assert.equal(record.retentionError, reason);
  const clean = await fixture(t, { storeAnswer: { status: 'verified' } });
  assert.equal('retentionError' in await clean.create(), false);
});

test('an update still running after an hour fails the set before anything is made, saying why', async t => {
  const f = await fixture(t, { endsAfterPolls: Infinity });
  await assert.rejects(f.create(), { message: 'The update of memos was still running after an hour of waiting, so the backup did not start.' });
  assert.deepEqual(f.state.archives, []);
  assert.equal(f.state.polls, 12 * 60, 'an hour of 5-second waits, then no more');
  assert.deepEqual(await readdir(f.sets), [], 'nothing is left of the set');
});

test('an update that starts after the core archive: that app is backed up after the others', async t => {
  const f = await fixture(t, { starts: 'after-core' });
  const record = await f.create();
  assert.equal(record.status, 'completed');
  assert.deepEqual(f.state.archives, ['core', 'photos', 'memos'], 'the other apps first; memos once its update ended');
  assert.equal(f.state.polls, 3);
  assert.deepEqual(record.apps, ['memos', 'photos']);
  assert.ok(f.state.messages.includes('Waiting for the update of memos to end before backing it up'));
});

test('an update that takes the app between the set\'s look and its lock is waited for too', async t => {
  const f = await fixture(t, { starts: 'at-lock' });
  const record = await f.create();
  assert.equal(record.status, 'completed');
  assert.deepEqual(f.state.archives, ['core', 'photos', 'memos']);
});

test('an app whose update runs past the hour is left out with its reason, and the set completes', async t => {
  const f = await fixture(t, { starts: 'after-core', endsAfterPolls: Infinity });
  const record = await f.create();
  assert.equal(record.status, 'completed');
  assert.deepEqual(f.state.archives, ['core', 'photos']);
  assert.equal(f.state.polls, 12 * 60);
  assert.deepEqual(record.apps, ['photos']);
  assert.equal(record.appCount, 1);
  assert.deepEqual(record.skippedApps, [{ appId: 'memos', reason: 'its app update was still running' }]);
  assert.deepEqual(f.state.stored[0].apps, ['photos'], 'the drive\'s catalog does not list the app the set lacks');
});

test('an update that ends waiting for recovery leaves the app out as unfinished', async t => {
  const f = await fixture(t, { starts: 'after-core', endsReserved: true });
  const record = await f.create();
  assert.equal(record.status, 'completed');
  assert.deepEqual(f.state.archives, ['core', 'photos']);
  assert.deepEqual(record.skippedApps, [{ appId: 'memos', reason: 'unfinished app update (run youeye app recover)' }]);
});

test('a shared folder whose app is being updated is copied once the update ended, or left out after the hour', async t => {
  const left = await fixture(t, { starts: 'after-core', sharedFolders: true, endsAfterPolls: Infinity });
  const record = await left.create();
  assert.equal(record.status, 'completed');
  assert.deepEqual(left.state.shared, []);
  assert.deepEqual(record.skippedSharedFolders, [{ name: 'media', reason: 'an app that uses it was still being updated' }]);
  assert.equal(left.state.polls, 12 * 60, 'the hour is shared by the app and the folder, not one each');

  const copied = await fixture(t, { starts: 'after-core', sharedFolders: true });
  const second = await copied.create();
  assert.deepEqual(copied.state.archives, ['core', 'photos', 'memos', 'shared-media']);
  assert.deepEqual(second.sharedFolders, ['media']);
  assert.equal(second.skippedSharedFolders, undefined);
});

test('an app update is seen as running from taking the app until it lets go, also when it throws', async () => {
  const { isAppUpdateRunning, runAsAppUpdate } = await import('../src/lib/market/update-admission');
  assert.equal(isAppUpdateRunning('memos'), false);
  const seen: boolean[] = [];
  await runAsAppUpdate('memos', async () => {
    seen.push(isAppUpdateRunning('memos'), isAppUpdateRunning('photos'));
    await runAsAppUpdate('memos', () => { seen.push(isAppUpdateRunning('memos')); });
    seen.push(isAppUpdateRunning('memos'));
  });
  assert.deepEqual(seen, [true, false, true, true]);
  assert.equal(isAppUpdateRunning('memos'), false);
  await assert.rejects(runAsAppUpdate('memos', async () => { throw new Error('download failed'); }), /download failed/);
  assert.equal(isAppUpdateRunning('memos'), false);
});

test('the updater holds the app as its update; withAppLifecycle with update marks it while the work runs', async t => {
  const source = readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8');
  assert.match(source, /oneUpdateAtATime\(\(\) => withAppLifecycle\(config\.appId, \(\) => updateMarketAppUnderLifecycle\(config, [\s\S]{0,200}?, reopened\),\s*\{ update: true \}\), UPDATE_EXCLUSION_WAIT_MS\)/);
  const directory = await mkdtemp(path.join(tmpdir(), 'update-running-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { AppUpdateJournalStore } = await import('../src/lib/market/update-journal');
  const { isAppUpdateRunning, withAppLifecycle } = await import('../src/lib/market/update-admission');
  const store = new AppUpdateJournalStore(directory);
  const seen: boolean[] = [];
  await withAppLifecycle('memos', () => { seen.push(isAppUpdateRunning('memos')); }, { store, update: true });
  await withAppLifecycle('memos', () => { seen.push(isAppUpdateRunning('memos')); }, { store });
  assert.deepEqual(seen, [true, false], 'only the update counts, not every hold of the app');
  assert.equal(isAppUpdateRunning('memos'), false);
});
