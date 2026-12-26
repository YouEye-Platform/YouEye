import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

// A scheduled backup counts only the apps its set holds. An app the set left out (its update unfinished, or still
// running after the set's hour of waiting) keeps its last run, so it stays due; it is named in the error, tried again
// no sooner than an hour later (the scheduler checks every minute) and only once its update no longer holds it, and
// the error clears once a set holds it.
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

function fixture() {
  const state = {
    // Apps whose update is unfinished: the set leaves them out.
    unfinished: new Set<string>(['photos']),
    runs: [] as string[][],
    // Why old automatic backups could not be removed from the drive.
    retentionError: undefined as string | undefined,
    config: {
      enabled: true, mediaId: 'drive-1', recoveryKeyStored: true, selectedApps: ['memos', 'photos'],
      schedule: { core: { frequency: 'daily', time: '03:00' }, defaultApp: { frequency: 'daily' }, overrides: {} },
    } as Record<string, any>,
  };
  const spineClient = {
    async getBackupConfig() { return structuredClone(state.config); },
    async setBackupConfig(config: Record<string, any>) { state.config = config; },
    async getBackupMedia() { return { media: [{ id: 'drive-1', state: 'ready' }] }; },
  };
  const scheduler = load('src/lib/backup/scheduler.ts', {
    // As createPlatformBackup ends: the apps it holds, and the ones it left out with the reason it records.
    './platform-backup': { createPlatformBackup: async (options: { selectedAppIds: string[] }) => {
      state.runs.push(options.selectedAppIds);
      const skipped = options.selectedAppIds.filter(appId => state.unfinished.has(appId));
      return { apps: options.selectedAppIds.filter(appId => !skipped.includes(appId)),
        skippedApps: skipped.map(appId => ({ appId, reason: 'unfinished app update (run youeye app recover)' })),
        retentionError: state.retentionError };
    } },
    '@/lib/spine/client': { spineClient },
    './backup-config': load('src/lib/backup/backup-config.ts', { '@/lib/spine/client': { spineClient } }),
    './shared-folder-choice': { applySharedFolderRule: async () => false },
    '@/lib/health/notification-bridge': { sendNotificationToUI: async () => {} },
    // An unfinished update holds its app until it is recovered.
    '@/lib/market/update-admission': { isAppUpdateReserved: (appId: string) => state.unfinished.has(appId) },
  });
  scheduler.resetLeftOutApps();
  return { state, scheduler };
}

test('an app the scheduled set left out stays due, is named, waits an hour, and is cleared once a set holds it', async () => {
  const f = fixture();
  const due = new Date('2026-12-04T12:00:00Z');
  due.setHours(3, 5, 0, 0); // the schedule's time (03:00) is local
  const at = (minutes: number) => new Date(due.getTime() + minutes * 60_000);

  await f.scheduler.checkScheduledBackup(at(0));
  assert.deepEqual(f.state.runs, [['memos', 'photos']]);
  const overrides = f.state.config.schedule.overrides;
  assert.equal(f.state.config.schedule.core.last_run, at(0).toISOString(), 'the core is in the set');
  assert.equal(overrides.memos?.last_run, at(0).toISOString(), 'memos is in the set');
  assert.equal(overrides.photos?.last_run, undefined, 'photos is not: it keeps its last run and stays due');
  assert.equal(f.state.config.lastError, 'photos was not backed up: its update had not finished. It is tried again once '
    + 'that update has ended.');

  // The scheduler checks every minute: within the hour photos is not tried again (and nothing else is due), nor
  // after it while its update still waits for recovery: each try would be a whole set leaving it out again.
  await f.scheduler.checkScheduledBackup(at(1));
  await f.scheduler.checkScheduledBackup(at(59));
  await f.scheduler.checkScheduledBackup(at(61));
  await f.scheduler.checkScheduledBackup(at(300));
  assert.equal(f.state.runs.length, 1);
  assert.equal(f.state.config.schedule.overrides.photos?.last_run, undefined, 'still due');
  assert.match(f.state.config.lastError, /^photos was not backed up/);

  // Once its update has finished, the next check holds it: backed up, and the error is gone.
  f.state.unfinished.clear();
  await f.scheduler.checkScheduledBackup(at(301));
  assert.equal(f.state.runs.length, 2);
  assert.deepEqual(f.state.runs.at(-1), ['photos']);
  assert.equal(f.state.config.schedule.overrides.photos?.last_run, at(301).toISOString());
  assert.equal(f.state.config.schedule.overrides.memos?.last_run, at(0).toISOString(), 'memos keeps its own run');
  assert.equal(f.state.config.lastError, undefined);
});

test('an app whose update has ended since it was left out is tried again an hour after it was left out', async () => {
  const f = fixture();
  const due = new Date('2026-12-04T12:00:00Z');
  due.setHours(3, 5, 0, 0);
  const at = (minutes: number) => new Date(due.getTime() + minutes * 60_000);
  await f.scheduler.checkScheduledBackup(at(0));
  // Its update was recovered in the meantime: within the hour it still waits, after it it is backed up.
  f.state.unfinished.clear();
  await f.scheduler.checkScheduledBackup(at(30));
  assert.equal(f.state.runs.length, 1);
  await f.scheduler.checkScheduledBackup(at(60));
  assert.deepEqual(f.state.runs.at(-1), ['photos']);
  assert.equal(f.state.config.lastError, undefined);
});

test('an app no longer selected for backup is no longer waited for', async () => {
  const f = fixture();
  const due = new Date('2026-12-04T12:00:00Z');
  due.setHours(3, 5, 0, 0);
  await f.scheduler.checkScheduledBackup(due);
  assert.match(f.state.config.lastError, /photos was not backed up/);
  // The owner stops backing up photos; the next run (memos due again the next day) no longer names it.
  f.state.config.selectedApps = ['memos'];
  await f.scheduler.checkScheduledBackup(new Date(due.getTime() + 24 * 60 * 60_000));
  assert.equal(f.state.config.lastError, undefined);
});

test('old backups that could not be removed are named, the backup counts as done, and a run that removes them clears it', async () => {
  const f = fixture();
  f.state.unfinished.clear();
  // As Settings saves the schedule: every app with its frequency.
  f.state.config.schedule.overrides = { memos: { frequency: 'daily' }, photos: { frequency: 'daily' } };
  const due = new Date('2026-12-04T12:00:00Z');
  due.setHours(3, 5, 0, 0);
  const reason = 'Older automatic backups could not be removed from the drive: the drive has errors';
  f.state.retentionError = reason;
  await f.scheduler.checkScheduledBackup(due);
  assert.equal(f.state.config.lastError, reason);
  assert.equal(f.state.config.schedule.core.last_run, due.toISOString());
  assert.equal(f.state.config.schedule.overrides.memos?.last_run, due.toISOString());
  await f.scheduler.checkScheduledBackup(new Date(due.getTime() + 60_000));
  assert.equal(f.state.runs.length, 1, 'nothing is due');

  // Beside an app the set left out, both are said.
  const next = new Date(due.getTime() + 24 * 60 * 60_000);
  f.state.unfinished.add('photos');
  await f.scheduler.checkScheduledBackup(next);
  assert.match(f.state.config.lastError, /^photos was not backed up: .* has ended\. Older automatic backups could not be removed/);

  f.state.unfinished.clear();
  f.state.retentionError = undefined;
  await f.scheduler.checkScheduledBackup(new Date(next.getTime() + 24 * 60 * 60_000));
  assert.equal(f.state.config.lastError, undefined);
});
