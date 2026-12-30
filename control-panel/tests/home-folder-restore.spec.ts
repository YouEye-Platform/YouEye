import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as storagePlaces from '../src/lib/storage-places';

// A restore gives a person's Home back only when it is picked (in Settings), or every Home the set holds (the setup
// wizard's restore onto a new box). Every picked copy is decrypted and checked before anything changes: the set's own
// `youeye/home/<person>/` entry, whose meta names the same person. The swap holds Drive from its keeper, stops it,
// gives the copy the person's uid on this box (the backup's when it is still free), so no two people share one and no
// restore is refused for it, and starts Drive again, also when it fails.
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
    // The copies an app restore left (none here): a refusal for space stays as it is.
    if (name === './leftovers') return { withRestoreCopiesHint: async (reason: string) => reason };
    if (name.startsWith('node:')) return nodeRequire(name);
    // Where Homes and shared folders are; no record on this machine unless a test makes one.
    if (/(^|\/)storage-places$/.test(name)) return storagePlaces;
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return exports;
}

const ADA = '0b6d3c1e-4a2f-4e8b-9c1d-2f3e4a5b6c7d';
const BEN = '0b6d3c1e-4a2f-4e8b-9c1d-2f3e4a5b6c7e';
const GONE = '0b6d3c1e-4a2f-4e8b-9c1d-2f3e4a5b6c7f';
const homeUid = load('src/lib/drive/home-uid.ts', { './constants': { PERSON_UID_MIN: 20000, PERSON_UID_MAX: 59999 } });
const liveHome = (person: string, username: string, uid: number) => ({ person, username, uid, name: `ye-home-${person}`, pool: 'default',
  limitBytes: null, deleteWithPerson: false, usedBy: ['youeye-drive'] });

async function world(t: test.TestContext, options: { failSwap?: string; kept?: boolean; failStart?: boolean; free?: number;
  homes?: Array<ReturnType<typeof liveHome> & { available?: false }>; aside?: Array<{ person: string; uid: number | null }>; driveStopped?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'home-folder-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const staging = path.join(dir, 'staging');
  const calls: string[] = [];
  const archives = new Map<string, Record<string, unknown>>();
  const running = new Set(options.driveStopped ? [] : ['youeye-drive']);
  const spineClient = {
    async restoreArchive(params: { archive_path: string; staging_dir: string }) {
      calls.push(`decrypt ${path.basename(path.dirname(params.archive_path)) === ADA ? 'ada' : path.basename(path.dirname(params.archive_path))}`);
      for (const [name, content] of Object.entries(archives.get(params.archive_path) ?? {})) {
        await mkdir(path.dirname(path.join(params.staging_dir, name)), { recursive: true });
        await writeFile(path.join(params.staging_dir, name), JSON.stringify(content));
      }
      return { staging_dir: params.staging_dir, message: 'ok' };
    },
    async restoreHomeFolder(params: Record<string, unknown>) {
      calls.push(`swap ${params.person === ADA ? 'ada' : params.person} ${params.pool} uid ${params.drive_uid ?? '-'} ${running.size ? 'drive running' : 'drive stopped'} ${existsSync(String(params.staging_dir)) ? 'staged' : 'missing'}`);
      if (options.kept) throw new Error('import failed; the live Home could not be put back yet (x): its files are kept whole as ye-replaced-1');
      if (options.failSwap === params.person) throw new Error('import failed');
      return { status: 'restored', volume: `ye-home-${params.person}`, replaced: true, instances: ['youeye-drive'] };
    },
  };
  const mocks = {
    '@/lib/spine/client': { spineClient },
    '@/lib/spine/free-space': { stagingFreeBytes: async () => options.free ?? 1024 ** 4 },
    '@/lib/drive/constants': { DRIVE_CONTAINER: 'youeye-drive', HOME_POOL: 'default', PERSON_UID_MIN: 20000, PERSON_UID_MAX: 59999 },
    './workspace': {
      BACKUP_STAGING_ROOT: staging,
      runningContainers: async (names: string[]) => names.filter(name => running.has(name)).sort(),
    },
    './full-restore': { readBackupEncryption: () => undefined },
    '@/lib/drive/homes': { listHomes: async () => options.homes ?? [liveHome(ADA, 'ada', 20000), liveHome(BEN, 'ben', 20001)],
      listHomesAside: async () => options.aside ?? [],
      homeNotConnected: (home: { username: string }) => `The Home of ${home.username} is on storage that isn't connected`, restoredHomeUid: homeUid.restoredHomeUid },
    '@/lib/drive/keeper': {
      withDriveSettled: async (work: () => Promise<unknown>) => { calls.push('drive lock'); return work(); },
      requestDriveReconcile: () => { calls.push('reconcile'); },
    },
    '@/lib/maintenance/container-maintenance': {
      withContainerMaintenance: async (names: string[], work: () => Promise<unknown>) => {
        calls.push(`hold ${names.join(',')}`);
        try { return await work(); } finally { calls.push('release'); }
      },
      holdContainersForOperation: (names: string[]) => { calls.push(`keep ${names.join(',')}`); return () => { calls.push('let go'); }; },
    },
    '@/lib/incus/snapshot': {
      stopContainer: async (name: string) => { calls.push(`stop ${name}`); running.delete(name); },
      startContainer: async (name: string) => {
        calls.push(`start ${name}`);
        if (options.failStart) throw new Error('start failed');
        running.add(name);
      },
    },
  };
  const restore = load('src/lib/backup/home-restore.ts', mocks);
  const set = path.join(dir, 'set');
  const addArchive = async (person: string, content: Record<string, unknown>) => {
    const file = path.join(set, 'youeye', 'home', person, `home-${person}-20261201-030000.tar.enc`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'encrypted');
    archives.set(file, content);
  };
  const homeArchive = (person: string, uid: number, username = 'ada') => ({
    'home-meta.json': { schema: 'youeye.backup.home-meta.v1', person, username, uid },
    'incus/recovery.json': { schema: 'youeye.backup.incus.v1', runtimes: [],
      volumes: [{ pool: 'default', name: `ye-home-${person}`, file: `incus/volumes/default/ye-home-${person}.tar.gz` }] },
  });
  return { restore, calls, set, staging, addArchive, homeArchive, running };
}

const noEvents = () => undefined;

test('the Homes a point can give back: those it lists, named where the box knows the person', async t => {
  const { restore } = await world(t);
  const names = new Map([[ADA, 'Ada Lovelace']]);
  assert.equal(JSON.stringify(restore.restorableHomeFolders({ home_folders: [BEN, ADA, '../core', ADA] }, names, new Set([ADA]))),
    JSON.stringify([{ person: ADA, name: 'Ada Lovelace', onBox: true }, { person: BEN, name: null, onBox: false }]));
  assert.equal(JSON.stringify(restore.restorableHomeFolders({ home_folders: null }, names)), '[]', 'a point without the list holds none');
  assert.equal(JSON.stringify(restore.restorableHomeFolders({}, names)), '[]');
  assert.deepEqual(restore.parseHomeFolderSelection(undefined), []);
  assert.deepEqual(restore.parseHomeFolderSelection([ADA]), [ADA]);
  for (const bad of [ADA, [ADA, ADA], ['../core'], [1]]) assert.equal(restore.parseHomeFolderSelection(bad), null);
});

test('a picked Home is decrypted and checked, then swapped in with Drive held and stopped, and Drive starts again', async t => {
  const { restore, calls, set, addArchive, homeArchive, staging } = await world(t);
  await addArchive(ADA, homeArchive(ADA, 20000));
  const prepared = await restore.prepareHomeFolderCopies({ backupPath: set, passphrase: 'p', people: [ADA] }, noEvents);
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].uid, 20000);
  await restore.restoreHomeFolders(prepared, noEvents);
  assert.deepEqual(calls, ['decrypt ada', 'hold youeye-drive', 'drive lock', 'stop youeye-drive',
    'swap ada default uid 20000 drive stopped staged', 'start youeye-drive', 'release', 'reconcile']);
  await restore.discardHomeFolderCopies(prepared);
  assert.deepEqual(await readdir(path.join(staging, 'restore')), [], 'the staging is removed');
});

test('a Drive that was stopped stays stopped; the keeper starts it as it should be', async t => {
  const { restore, calls, set, addArchive, homeArchive } = await world(t, { driveStopped: true });
  await addArchive(ADA, homeArchive(ADA, 20000));
  await restore.restoreHomeFolders(await restore.prepareHomeFolderCopies({ backupPath: set, passphrase: 'p', people: [ADA] }, noEvents), noEvents);
  assert.equal(calls.some(call => call.startsWith('start') || call.startsWith('stop')), false);
  assert.ok(calls.includes('reconcile'));
});

test('a set without the Home, a copy that is another person\'s, or no room changes nothing', async t => {
  const missing = await world(t);
  await assert.rejects(missing.restore.prepareHomeFolderCopies({ backupPath: missing.set, passphrase: 'p', people: [ADA] }, noEvents),
    (error: Error & { code?: string }) => error.code === 'no-copy');
  const foreign = await world(t);
  await foreign.addArchive(ADA, foreign.homeArchive(BEN, 20001));
  await assert.rejects(foreign.restore.prepareHomeFolderCopies({ backupPath: foreign.set, passphrase: 'p', people: [ADA] }, noEvents),
    (error: Error & { code?: string }) => error.code === 'no-copy');
  assert.deepEqual(await readdir(path.join(foreign.staging, 'restore')), [], 'the decrypted copy is removed');
  const full = await world(t, { free: 1024 });
  await full.addArchive(ADA, full.homeArchive(ADA, 20000));
  await assert.rejects(full.restore.prepareHomeFolderCopies({ backupPath: full.set, passphrase: 'p', people: [ADA] }, noEvents),
    (error: Error & { code?: string }) => error.code === 'no-space' && /Not enough free space on Data/.test(error.message));
  assert.deepEqual(full.calls, [], 'nothing is decrypted');
  // Two picked, the second without a copy: the first one's staging goes too.
  const two = await world(t);
  await two.addArchive(ADA, two.homeArchive(ADA, 20000));
  await assert.rejects(two.restore.prepareHomeFolderCopies({ backupPath: two.set, passphrase: 'p', people: [ADA, BEN] }, noEvents));
  assert.deepEqual(await readdir(path.join(two.staging, 'restore')), []);
});

test('a Home is put back on its own storage location; one whose location isn\'t connected refuses before anything changes', async t => {
  const second = await world(t, { homes: [{ ...liveHome(ADA, 'ada', 20000), pool: 'tank' }] });
  await second.addArchive(ADA, second.homeArchive(ADA, 20000));
  await second.restore.restoreHomeFolders(
    await second.restore.prepareHomeFolderCopies({ backupPath: second.set, passphrase: 'p', people: [ADA] }, noEvents), noEvents);
  assert.ok(second.calls.includes('swap ada tank uid 20000 drive stopped staged'), second.calls.join('\n'));
  const away = await world(t, { homes: [{ ...liveHome(ADA, 'ada', 20000), pool: 'usb', available: false }] });
  await away.addArchive(ADA, away.homeArchive(ADA, 20000));
  await assert.rejects(away.restore.prepareHomeFolderCopies({ backupPath: away.set, passphrase: 'p', people: [ADA] }, noEvents),
    (error: Error & { code?: string }) => error.code === 'not-connected'
      && error.message === "The Home of ada is on storage that isn't connected; connect it first");
  assert.deepEqual(away.calls, [], 'nothing is decrypted or swapped');
});

test('a Home that went away between the check and the swap is not put on internal storage', async t => {
  const homes = [{ ...liveHome(ADA, 'ada', 20000), pool: 'usb' }] as Array<ReturnType<typeof liveHome> & { available?: false }>;
  const { restore, calls, set, addArchive, homeArchive } = await world(t, { homes });
  await addArchive(ADA, homeArchive(ADA, 20000));
  const prepared = await restore.prepareHomeFolderCopies({ backupPath: set, passphrase: 'p', people: [ADA] }, noEvents);
  homes[0].available = false;
  await assert.rejects(restore.restoreHomeFolders(prepared, noEvents), /isn't connected/);
  assert.equal(calls.some(call => call.startsWith('swap')), false, calls.join('\n'));
});

test('a person with no Home the box can see, and a record that can\'t be read: refused, not put on internal storage', async t => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'home-places-')), 'storage-places.json');
  t.after(() => { delete process.env.YOUEYE_STORAGE_PLACES_PATH; return rm(path.dirname(file), { recursive: true, force: true }); });
  process.env.YOUEYE_STORAGE_PLACES_PATH = file;
  await writeFile(file, '{}');
  const { restore, calls, set, addArchive, homeArchive } = await world(t, { homes: [] });
  await addArchive(ADA, homeArchive(ADA, 20000));
  await assert.rejects(restore.prepareHomeFolderCopies({ backupPath: set, passphrase: 'p', people: [ADA] }, noEvents),
    /The record of where Homes and shared folders are stored could not be read/);
  assert.deepEqual(calls, []);
});

test('swapped uids (a setup restore left both Homes out, the keeper made them in another order): each restore takes the person\'s uid on this box', async t => {
  // In the backup Ben had 20000 and Ada 20001; on this box the keeper gave Ada 20000 and Ben 20001.
  const homes = [liveHome(ADA, 'ada', 20000), liveHome(BEN, 'ben', 20001)];
  const { restore, calls, set, addArchive, homeArchive } = await world(t, { homes });
  await addArchive(ADA, homeArchive(ADA, 20001));
  await addArchive(BEN, homeArchive(BEN, 20000, 'ben'));
  const prepared = await restore.prepareHomeFolderCopies({ backupPath: set, passphrase: 'p', people: [ADA, BEN] }, noEvents);
  await restore.restoreHomeFolders(prepared, noEvents);
  assert.ok(calls.includes('swap ada default uid 20000 drive stopped staged'), calls.join('\n'));
  assert.ok(calls.includes(`swap ${BEN} default uid 20001 drive stopped staged`), calls.join('\n'));
});

test('a removed person\'s Home whose backup uid is someone else\'s now (or set aside) gets the lowest free uid', async t => {
  const { restore, calls, set, addArchive, homeArchive } = await world(t, { aside: [{ person: BEN, uid: 20002 }] });
  await addArchive(GONE, homeArchive(GONE, 20001, ''));
  const prepared = await restore.prepareHomeFolderCopies({ backupPath: set, passphrase: 'p', people: [GONE] }, noEvents);
  await restore.restoreHomeFolders(prepared, noEvents);
  assert.ok(calls.includes(`swap ${GONE} default uid 20003 drive stopped staged`), calls.join('\n'));
});

test('a removed person\'s Home comes back with no live Home, under its own uid', async t => {
  const { restore, calls, set, addArchive, homeArchive } = await world(t);
  await addArchive(GONE, homeArchive(GONE, 20005, ''));
  const prepared = await restore.prepareHomeFolderCopies({ backupPath: set, passphrase: 'p', people: [GONE] }, noEvents);
  await restore.restoreHomeFolders(prepared, noEvents);
  assert.ok(calls.includes(`swap ${GONE} default uid 20005 drive stopped staged`));
});

test('a failed swap starts Drive again and names the Home; one Spine kept whole says so', async t => {
  const failed = await world(t, { failSwap: ADA });
  await failed.addArchive(ADA, failed.homeArchive(ADA, 20000));
  const prepared = await failed.restore.prepareHomeFolderCopies({ backupPath: failed.set, passphrase: 'p', people: [ADA] }, noEvents);
  await assert.rejects(failed.restore.restoreHomeFolders(prepared, noEvents), /the Home of ada was not restored and is as it was \(import failed\)/);
  assert.deepEqual(failed.calls.slice(-4), ['swap ada default uid 20000 drive stopped staged', 'start youeye-drive', 'release', 'reconcile']);
  assert.ok(failed.running.has('youeye-drive'));

  const kept = await world(t, { kept: true });
  await kept.addArchive(ADA, kept.homeArchive(ADA, 20000));
  const copies = await kept.restore.prepareHomeFolderCopies({ backupPath: kept.set, passphrase: 'p', people: [ADA] }, noEvents);
  await assert.rejects(kept.restore.restoreHomeFolders(copies, noEvents), /its files are kept whole and are put back at the next restore of the Home/);
  assert.ok(kept.running.has('youeye-drive'), 'Drive serves the other people meanwhile');

  const stuck = await world(t, { failStart: true });
  await stuck.addArchive(ADA, stuck.homeArchive(ADA, 20000));
  const restored = await stuck.restore.prepareHomeFolderCopies({ backupPath: stuck.set, passphrase: 'p', people: [ADA] }, noEvents);
  await assert.rejects(stuck.restore.restoreHomeFolders(restored, noEvents), /the Home of ada was restored, but Drive did not start again/);
});

test('setup: every Home the set holds comes back, each on its own; one that can\'t is named with its reason', async t => {
  const { restore, calls, set, addArchive, homeArchive } = await world(t, { failSwap: BEN });
  await addArchive(ADA, homeArchive(ADA, 20000));
  await addArchive(BEN, homeArchive(BEN, 20001, 'ben'));
  await mkdir(set, { recursive: true });
  await writeFile(path.join(set, 'backup-set.json'), JSON.stringify({ homeFolders: [BEN, ADA, GONE, '../core'] }));
  const result = await restore.restoreSetHomeFolders({ backupPath: set, passphrase: 'p' }, noEvents);
  assert.equal(JSON.stringify(result), JSON.stringify({ restored: [ADA],
    notRestored: [{ person: BEN, reason: 'failed' }, { person: GONE, reason: 'no-copy' }] }));
  assert.ok(calls.includes('swap ada default uid 20000 drive stopped staged'));
  // A set that holds no Home does nothing.
  const none = await world(t);
  await mkdir(none.set, { recursive: true });
  await writeFile(path.join(none.set, 'backup-set.json'), JSON.stringify({ apps: ['notes'] }));
  assert.equal(JSON.stringify(await none.restore.restoreSetHomeFolders({ backupPath: none.set, passphrase: 'p' }, noEvents)),
    JSON.stringify({ restored: [], notRestored: [] }));
  assert.deepEqual(none.calls, []);
  // Drive's hold for the setup restore is the process hold, released once.
  const release = await none.restore.holdDriveForSetup();
  release();
  assert.deepEqual(none.calls, ['keep youeye-drive', 'let go']);
});

/** The Settings restore route with its work replaced. */
async function restoreRoute(t: test.TestContext) {
  const { restore } = await world(t);
  const calls: string[] = [];
  const route = load('src/app/api/backup/restore/route.ts', {
    'next/server': {},
    '@/lib/market/update-admission': {
      holdPlatformLifecycle: async () => ({ run: (work: () => unknown) => work(), release() {} }),
      withUserOperationLockWait: (work: () => unknown) => work(),
    },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: () => false },
    '@/lib/auth': { getSession: async () => ({ isAdmin: true }), verifyCSRFToken: async () => true },
    '@/lib/backup/full-restore': {
      restoreApps: async (config: { appIds: string[] }) => { calls.push(`apps ${config.appIds.join(',')}`); },
      fullRestore: async () => { calls.push('full'); }, rollBackRestore: async () => { calls.push('rollback'); },
      holdRestoreServices: () => () => undefined,
    },
    '@/lib/backup/platform-backup': {
      validateBackupPassphrase: (value: unknown) => String(value),
      validateRestoreOperationId: (value: unknown) => String(value),
      withRestoreLock: (work: () => Promise<unknown>) => work(),
      holdBackupOperations: () => () => undefined,
      writeRestoreStatus: async (status: Record<string, unknown>) => { if (status.status !== 'running') calls.push(`${status.status}: ${status.message}`); },
      readRestoreStatus: async () => null,
      recoveryImportErrorMessage: () => 'import failed', recoveryPointBusy: () => false, backupSetPath: () => '/nowhere',
    },
    '@/lib/spine/client': { spineClient: {
      getExternalRecoveryPoints: async () => ({ recovery_points: [
        { backup_id: 'backup-1', created_at: '2026-12-01T00:00:00Z', apps: ['notes'], size_bytes: 1, shared_folders: ['media'], home_folders: [ADA] }] }),
      importBackupSet: async () => ({ backup_path: '/nowhere/backup-1' }),
      restartControl: async () => { calls.push('restart'); },
    } },
    '@/lib/market/install-tracker': { logOperationFailure() {} },
    '@/lib/market/metadata': { listInstalledApps: async () => [] },
    '@/lib/backup/shared-restore': {
      parseSharedFolderSelection: (value: unknown) => (value === undefined ? [] : value),
      restorableSharedFolders: () => [{ name: 'media', apps: [] }],
      prepareSharedFolderCopies: async (config: { groups: string[] }) => { calls.push(`prepare shared ${config.groups.join(',')}`); return config.groups; },
      restoreSharedFolders: async () => { calls.push('swap shared'); },
      discardSharedFolderCopies: async () => {},
    },
    '@/lib/backup/home-restore': {
      parseHomeFolderSelection: restore.parseHomeFolderSelection,
      restorableHomeFolders: restore.restorableHomeFolders,
      prepareHomeFolderCopies: async (config: { people: string[] }) => {
        calls.push(`prepare homes ${config.people.length}`);
        return config.people.map(person => ({ person, stagingDir: `/staging/${person}`, uid: 20000, username: 'ada' }));
      },
      restoreHomeFolders: async (copies: unknown[]) => { calls.push(`swap homes ${copies.length}`); },
      discardHomeFolderCopies: async (copies: unknown[]) => { calls.push(`discard homes ${copies.length}`); },
    },
  });
  const post = async (body: Record<string, unknown>) => {
    const response: Response = await route.POST(new Request('https://cp.example.test/api/backup/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 't' },
      body: JSON.stringify({ backupId: 'backup-1', mediaId: 'drive-1', confirm: true, passphrase: 'a long passphrase', operationId: 'op-1', ...body }),
    }));
    return { status: response.status, text: await response.text() };
  };
  return { post, calls };
}

test('the restore request checks the picked Homes, prepares them first and swaps them in after the apps and shared folders', async t => {
  const { post, calls } = await restoreRoute(t);
  assert.equal((await post({ homeFolders: ADA })).status, 400);
  const foreign = await post({ homeFolders: [BEN] });
  assert.equal(foreign.status, 400);
  assert.match(foreign.text, /does not hold/);
  assert.deepEqual(calls, [], 'a refused request changes nothing');
  const alone = await post({ homeFolders: [ADA] });
  assert.equal(alone.status, 200);
  assert.deepEqual(calls, ['prepare homes 1', 'swap homes 1', 'completed: Selected Home folders restored.', 'discard homes 1']);
  calls.length = 0;
  await post({ appIds: ['notes'], sharedFolders: ['media'], homeFolders: [ADA] });
  assert.deepEqual(calls, ['prepare shared media', 'prepare homes 1', 'apps notes', 'swap shared', 'swap homes 1',
    'completed: Selected apps, shared folders, and Home folders restored.', 'discard homes 1']);
});
