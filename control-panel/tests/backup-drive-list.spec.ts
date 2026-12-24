/**
 * A backup drive whose list of recovery points was lost or damaged (a power cut right after a backup) is never shown
 * as empty: Settings → Backup and a new box's setup restore say the list can't be read and ask for the recovery key,
 * which reads the points back from the drive (Spine's catalog rebuild). Points read back say "found on the drive".
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, '..');
const load = (filename: string, dependencies: Record<string, unknown>): Record<string, any> => {
  const output = ts.transpileModule(readFileSync(path.join(root, filename), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: filename,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name in dependencies) return dependencies[name];
    if (name.startsWith('node:')) return require(name);
    throw new Error(`Unexpected dependency ${name} in ${filename}`);
  }, exports);
  return exports;
};

class SpineAPIError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}
class LockBusy extends Error {
  constructor() { super('App update executor lock is busy'); this.name = 'AppUpdateExecutorLockBusyError'; }
}

const lostPoint = { backup_id: 'backup-20261201T030000Z-0000aaaa', created_at: '2026-12-01T03:00:00.000Z', apps: ['notes'],
  rebuilt_at: '2026-12-19T08:00:00Z' };
const listedPoint = { backup_id: 'backup-20261218T030000Z-0000bbbb', created_at: '2026-12-18T03:00:00.000Z', apps: ['immich'] };

function fixture() {
  const state = {
    catalogs: {
      whole: { recovery_points: [listedPoint], catalog: 'ok' },
      lost: { recovery_points: [], catalog: 'unreadable' },
    } as Record<string, { recovery_points: unknown[]; catalog: string }>,
    rebuilds: [] as Array<Record<string, unknown>>,
    rebuild: async (): Promise<unknown> => ({ recovery_points: [lostPoint] }),
    busy: false,
    session: { isAdmin: true, setupOwnerId: 'owner', setupSessionId: 'session' } as Record<string, unknown> | null,
    setupCompleted: false,
  };
  const media = [
    { id: 'whole', device: '/dev/sdb', model: 'Drive A', size_bytes: 1, state: 'ready' },
    { id: 'lost', device: '/dev/sdc', model: 'Drive B', size_bytes: 1, state: 'available' },
    { id: 'blank', device: '/dev/sdd', size_bytes: 1, state: 'blank' },
  ];
  const spineClient = {
    getBackupMedia: async () => ({ media }),
    getExternalRecoveryPoints: async (id: string) => {
      if (!state.catalogs[id]) throw new SpineAPIError('drive gone', 400);
      return state.catalogs[id];
    },
    rebuildRecoveryCatalog: async (params: Record<string, unknown>) => { state.rebuilds.push(params); return state.rebuild(); },
    getConfig: async () => ({ setup_completed: state.setupCompleted }),
  };
  const spine = { spineClient, SpineAPIError };
  const lists = load('src/lib/backup/drive-recovery-list.ts', {
    '@/lib/spine/client': spine,
    '@/lib/market/update-executor-lock': {
      isAppUpdateExecutorLockBusy: (error: unknown) => error instanceof Error && error.name === 'AppUpdateExecutorLockBusyError',
    },
    './platform-backup': { withRestoreLock: async (work: () => Promise<unknown>) => { if (state.busy) throw new LockBusy(); return work(); } },
  });
  const points = load('src/lib/setup/restore-points.ts', {});
  const platform = {
    validateBackupPassphrase: (value: unknown) => {
      if (typeof value !== 'string' || value.length < 12 || value.length > 256) throw new Error('Backup passphrase must contain 12 to 256 characters.');
      return value;
    },
    validateRestoreOperationId: () => { throw new Error('unused'); }, readRestoreStatus: async () => null, withRestoreLock: async () => {},
  };
  const nextServer = { NextResponse: { json: (value: unknown, init?: ResponseInit) => Response.json(value, init) } };
  const auth = { getSession: async () => state.session, verifyCSRFToken: async () => true };
  const setupRestore = load('src/app/api/setup/restore/route.ts', {
    'next/server': nextServer, '@/lib/auth': auth, '@/lib/spine/client': spine,
    '@/lib/setup/lifecycle': {}, '@/lib/setup/app-picks': {}, '@/lib/backup/full-restore': {}, '@/lib/backup/shared-restore': {},
    '@/lib/backup/home-restore': {},
    '@/lib/backup/platform-backup': platform,
    '@/lib/setup/restore-recovery': { SetupRestoreStore: class {} },
    '@/lib/setup/restore-source': {},
    '@/lib/backup/drive-recovery-list': lists, '@/lib/setup/restore-points': points,
  });
  const setupDrive = load('src/app/api/setup/restore/drive/route.ts', {
    'next/server': nextServer, '@/lib/auth': auth, '@/lib/spine/client': spine,
    '@/lib/backup/platform-backup': platform, '@/lib/backup/drive-recovery-list': lists, '@/lib/setup/restore-points': points,
  });
  const mediaRoute = load('src/app/api/backup/media/route.ts', {
    'next/server': nextServer, '@/lib/auth': auth, '@/lib/spine/client': spine, '@/lib/backup/backup-config': {},
    '@/lib/backup/drive-recovery-list': lists,
  });
  const post = (route: Record<string, any>, body: unknown) => route.POST(new Request('http://box.test/api', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'fixture' }, body: JSON.stringify(body),
  })) as Promise<Response>;
  return { state, lists, setupRestore, setupDrive, mediaRoute, post };
}

test('a drive whose list was lost is named as unreadable, never shown as an empty drive', async () => {
  const f = fixture();
  const lists = await f.lists.readDriveRecoveryLists([
    { id: 'whole', model: 'Drive A', state: 'ready' }, { id: 'lost', state: 'available' },
    { id: 'gone', model: 'Drive C', state: 'ready' }, { id: 'blank', state: 'blank' },
  ]);
  assert.deepEqual(lists.map((list: { media: { id: string }; readable: boolean; points: unknown[] }) => [list.media.id, list.readable, list.points.length]),
    [['whole', true, 1], ['lost', false, 0], ['gone', true, 0]], 'a drive Spine cannot answer for shows nothing; a blank one is not asked');
  assert.deepEqual(f.lists.unreadableDrives(lists), [{ mediaId: 'lost', driveName: 'Backup drive' }]);
});

test('the setup restore answers "type the recovery key" for an unreadable list, and reads the points back with it', async () => {
  const f = fixture();
  const listed = await (await f.setupRestore.GET({ nextUrl: new URL('http://box.test/api/setup/restore') })).json();
  assert.deepEqual(listed.unreadableDrives, [{ mediaId: 'lost', driveName: 'Drive B' }]);
  assert.deepEqual(listed.recoveryPoints, [{ backupId: listedPoint.backup_id, createdAt: listedPoint.created_at, apps: ['immich'],
    mediaId: 'whole', driveName: 'Drive A', foundOnDrive: false }]);

  const read = await f.post(f.setupDrive, { mediaId: 'lost', passphrase: 'the recovery key typed' });
  assert.equal(read.status, 200);
  assert.deepEqual((await read.json()).recoveryPoints, [{ backupId: lostPoint.backup_id, createdAt: lostPoint.created_at,
    apps: ['notes'], mediaId: 'lost', driveName: 'Drive B', foundOnDrive: true }]);
  assert.deepEqual(f.state.rebuilds, [{ media_id: 'lost', passphrase: 'the recovery key typed' }]);

  f.state.rebuild = async () => { throw new SpineAPIError('The recovery key does not open the backups on this drive', 422); };
  const wrong = await f.post(f.setupDrive, { mediaId: 'lost', passphrase: 'another recovery key' });
  assert.equal(wrong.status, 422);
  assert.equal((await wrong.json()).code, 'wrong-key');

  f.state.rebuild = async () => { throw new SpineAPIError('Could not read the recovery points back from the drive: I/O error', 400); };
  const failed = await f.post(f.setupDrive, { mediaId: 'lost', passphrase: 'the recovery key typed' });
  assert.equal(failed.status, 400);
  assert.deepEqual(await failed.json(), { error: 'The recovery points could not be read from the drive.', code: 'failed' },
    'Spine\'s reason is not passed to the page');

  f.state.busy = true;
  const busy = await f.post(f.setupDrive, { mediaId: 'lost', passphrase: 'the recovery key typed' });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, 'busy');
});

test('reading a drive back during setup needs the setup owner, an incomplete setup, a key and an attached drive', async () => {
  const f = fixture();
  assert.equal((await f.post(f.setupDrive, { mediaId: 'lost', passphrase: 'short' })).status, 400);
  assert.equal((await f.post(f.setupDrive, { mediaId: 'blank', passphrase: 'the recovery key typed' })).status, 400);
  assert.equal((await f.post(f.setupDrive, { mediaId: 'elsewhere', passphrase: 'the recovery key typed' })).status, 400);
  f.state.setupCompleted = true;
  assert.equal((await f.post(f.setupDrive, { mediaId: 'lost', passphrase: 'the recovery key typed' })).status, 403);
  f.state.setupCompleted = false;
  f.state.session = { isAdmin: true };
  assert.equal((await f.post(f.setupDrive, { mediaId: 'lost', passphrase: 'the recovery key typed' })).status, 403);
  assert.deepEqual(f.state.rebuilds, []);
});

test('Settings reads a drive back with the typed key or the saved one, and says when the key is another', async () => {
  const f = fixture();
  const typed = await f.post(f.mediaRoute, { action: 'read-drive', mediaId: 'lost', passphrase: 'the recovery key typed' });
  assert.equal(typed.status, 200);
  assert.deepEqual(await typed.json(), { status: 'read', count: 1 });
  const stored = await f.post(f.mediaRoute, { action: 'read-drive', mediaId: 'lost', useStoredPassphrase: true });
  assert.equal(stored.status, 200);
  assert.deepEqual(f.state.rebuilds, [{ media_id: 'lost', passphrase: 'the recovery key typed' }, { media_id: 'lost', use_stored_passphrase: true }]);
  assert.equal((await f.post(f.mediaRoute, { action: 'read-drive', mediaId: 'lost', passphrase: 'short' })).status, 400);

  f.state.rebuild = async () => { throw new SpineAPIError('The recovery key does not open the backups on this drive', 422); };
  const wrong = await f.post(f.mediaRoute, { action: 'read-drive', mediaId: 'lost', passphrase: 'another recovery key' });
  assert.equal(wrong.status, 422);
  assert.equal((await wrong.json()).code, 'wrong-key');
});
