/**
 * A removal that failed at one step and is finished later (by the network pass or `youeye app remove <app> --force`)
 * does everything the normal one does: the sign-in client, forward-auth and the DNS records go, and the app's access
 * record is closed, so the app installs again. The same for a failed install.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertRestoredAdmission } from '../src/lib/backup/app-restore-intent';
import { scanCleanupWorld, type AccessRecord, type AccessState } from './fixtures/scan-cleanup';

const ID = '20000000-0000-4000-8000-000000000001';
const OTHER = '20000000-0000-4000-8000-000000000002';

function world(state: AccessState | null, options: Partial<Parameters<typeof scanCleanupWorld>[0]> = {}, installationId = ID) {
  const access = { record: state ? { state, installationId } as AccessRecord : null };
  const w = scanCleanupWorld({ appId: 'notes-app', installationId: ID, access: {
    read: async () => access.record,
    close: async (keepData) => { access.record!.state = keepData ? 'retained' : 'deleted'; },
  }, ...options });
  return { ...w, access };
}

test('a removal whose DNS step or sign-in client failed once is finished by the next pass: nothing of it is left', async () => {
  for (const step of ['dns', 'client'] as const) {
    const w = world('pending', { fail: { [step]: 1 } });
    assert.ok((await w.cleanup({ keepData: false })).unresolved.length, `${step} failed`);
    assert.ok(w.world.lease && w.world.record, 'the lease stays, so the pass comes back');
    assert.equal(w.access.record!.state, 'pending', 'closed only once all else is gone');
    assert.deepEqual((await w.cleanup({ keepData: false })).unresolved, []);
    assert.ok(w.bare(), step);
    assert.deepEqual(w.world.volumes, []);
    assert.equal(w.access.record!.state, 'deleted');
  }
});

test('the access record is closed before the network goes; failing there leaves the lease for the next pass', async () => {
  const w = world('pending', { fail: { access: 1 } });
  assert.match((await w.cleanup({ keepData: false })).unresolved.join(), /access:notes-app/);
  assert.equal(w.world.lease?.stage, 'scan-cleanup-delete-data');
  assert.deepEqual((await w.cleanup({ keepData: false })).unresolved, []);
  assert.deepEqual([w.access.record!.state, w.bare()], ['deleted', true]);
  // The network fails after it: the pass that comes back finds it closed.
  const later = world('pending', { fail: { network: 1 } });
  assert.match((await later.cleanup({ keepData: false })).unresolved.join(), /network:notes-app/);
  assert.deepEqual((await later.cleanup({ keepData: false })).unresolved, []);
  assert.deepEqual(later.world.log, ['access deleted', 'network failed']);
});

test('kept data that can be taken back keeps its access; what cannot be taken back leaves the record as it is', async () => {
  const kept = world('pending', { retained: { retainedRoots: { state: 'ready' } } });
  assert.deepEqual((await kept.cleanup({ keepData: true })).unresolved, []);
  assert.deepEqual([kept.access.record!.state, kept.world.volumes.length], ['retained', 1]);
  // Closed as retained before the copy was made, as a keep-data removal does: nothing is written again.
  const closed = world('retained', { retained: { retainedRoots: { state: 'ready' } } });
  assert.deepEqual((await closed.cleanup({ keepData: true })).unresolved, []);
  assert.deepEqual(closed.world.log, []);
  // Only the volumes are left and nothing names them: `--force --delete-data` must still be able to finish it.
  const volumesOnly = world('pending', { record: null, instances: [] });
  assert.deepEqual((await volumesOnly.cleanup({ keepData: true, force: true })).unresolved, []);
  assert.deepEqual([volumesOnly.access.record!.state, volumesOnly.world.volumes.length], ['pending', 1]);
  volumesOnly.world.lease = { bridgeName: 'yeapp1', state: 'cleanup_pending', stage: '' };
  assert.deepEqual((await volumesOnly.cleanup({ keepData: false, force: true })).unresolved, []);
  assert.deepEqual([volumesOnly.access.record!.state, volumesOnly.world.volumes.length], ['deleted', 0]);
});

const installing = (extra: object = {}) => ({ appId: 'notes-app', installationId: ID, lifecycleState: 'installing',
  subdomain: 'notes-app', domain: 'box.example.test', containers: [{ name: 'main', containerName: 'app-notes-app' }],
  ssoClientId: 'youeye-app-notes-app', forwardAuthEnabled: true, storageVolumes: [], ...extra });

test('an install that never finished: a fresh one is closed as deleted, an unfinished restore stays as it is', async () => {
  const fresh = world('ready', { record: installing(), volumes: [] });
  // The pass asks to keep data by default; a fresh install that never finished has none.
  assert.deepEqual((await fresh.cleanup({ keepData: true })).unresolved, []);
  assert.deepEqual([fresh.access.record!.state, fresh.bare()], ['deleted', true]);
  const restore = world('ready', { record: installing({ recoveryPreserveData: true }) });
  assert.deepEqual((await restore.cleanup({ keepData: true })).unresolved, []);
  assert.equal(restore.access.record!.state, 'ready');
});

test('--force closes a record that is all an earlier installation left', async () => {
  for (const state of ['pending', 'ready'] as const) {
    for (const keepData of [true, false]) {
      const w = world(state, { record: null, instances: [], volumes: [] });
      assert.deepEqual((await w.cleanup({ keepData, force: true })).unresolved, []);
      assert.equal(w.access.record!.state, 'deleted');
      // No record names a host or a client: none is guessed.
      assert.deepEqual([w.world.dns.size, w.world.clients.size], [1, 1]);
    }
  }
});

test('data that is set aside, and the record of another installation, are never closed', async () => {
  const aside = world('quarantined');
  assert.match((await aside.cleanup({ keepData: false })).unresolved.join(), /quarantined/);
  assert.equal(aside.access.record!.state, 'quarantined');
  const foreign = world('pending', {}, OTHER);
  assert.deepEqual((await foreign.cleanup({ keepData: false })).unresolved, []);
  assert.equal(foreign.access.record!.state, 'pending');
});

test('before a new install, a record that is all an earlier installation left is closed; anything left refuses it', async () => {
  const bare = { record: null, instances: [], volumes: [] };
  const gone = async (state: AccessState | null, options: Parameters<typeof world>[1] = {}, lease = false) => {
    const w = world(state, { ...bare, ...options });
    if (!lease) w.world.lease = null;
    await w.reconciler.closeAbandonedAccessRecord('notes-app');
    return w.access.record?.state ?? null;
  };
  assert.equal(await gone('pending'), 'deleted');
  assert.equal(await gone('ready'), 'deleted');
  for (const state of ['retained', 'deleted', 'quarantined', null] as const) assert.equal(await gone(state), state);
  const leftovers = { name: 'AppLeftoversError', message: 'leftovers of notes-app' };
  await assert.rejects(gone('pending', { volumes: ['ye-notes-app-main-data'] }), leftovers);
  await assert.rejects(gone('ready', { instances: ['app-notes-app'] }), leftovers);
  await assert.rejects(gone('pending', {}, true), leftovers, 'its network is still there');
  await assert.rejects(gone('pending', { incusDown: true }), /could not be listed/);
  // Kept data and an installed app have their own paths.
  assert.equal(await gone('pending', { retained: { retainedRoots: { state: 'ready' } } }), 'pending');
  assert.equal(await gone('ready', { record: installing() }), 'ready');
});

test('a failed install closes the record it opened, and never fails for it', async () => {
  const close = async (state: AccessState, adopting: boolean, fail = 0) => {
    const w = world(state, { fail: { access: fail } });
    await w.reconciler.closeFailedInstallRecord('notes-app', { adopting });
    return w.access.record!.state;
  };
  assert.equal(await close('ready', false), 'deleted');
  assert.equal(await close('ready', true), 'retained');
  for (const state of ['retained', 'deleted', 'quarantined'] as const) assert.equal(await close(state, false), state);
  assert.equal(await close('ready', false, 1), 'ready', 'left for the next install, which closes it');
});

// ─── An app restore cut half-way: its clean-up leaves the access record, which the same restore asks for again ───

const OWNER = '30000000-0000-4000-8000-000000000001';
/** What the restore asks of the record before it puts the app back (app-restore-intent.ts). */
const restorable = (w: ReturnType<typeof world>) => assertRestoredAdmission(
  { appId: 'notes-app', ownerId: OWNER, ...w.access.record! } as unknown as Parameters<typeof assertRestoredAdmission>[0],
  { installationId: ID, ownerId: OWNER });
/** The app's record as a removal leaves it when a step fails; `restore` as the one a restore starts leaves it. */
const removing = (restore: boolean) => ({ appId: 'notes-app', installationId: ID, lifecycleState: 'active', enabled: false,
  serviceCredentialState: 'pending', subdomain: 'notes-app', domain: 'box.example.test', forwardAuthEnabled: true,
  ssoClientId: 'youeye-app-notes-app', containers: [{ name: 'main', containerName: 'app-notes-app' }],
  storageVolumes: [{ name: 'ye-notes-app-main-data', pool: 'default', installationId: ID }],
  ...(restore ? { removalForRestore: true } : {}) });
/** A fresh install of the app is not refused: the record the restore left is closed first. */
async function installsFresh(w: ReturnType<typeof world>) {
  await w.reconciler.closeAbandonedAccessRecord('notes-app');
  assert.equal(w.access.record!.state, 'deleted');
}

test("a restore's removal that failed at one step and is finished by the pass: the same restore still runs", async () => {
  // Finished by the pass, or by `youeye app remove <app> --force --delete-data`.
  for (const cleanup of [{ keepData: false }, { keepData: false, force: true }]) {
    const w = world('pending', { record: removing(true), fail: { dns: 1 } });
    assert.ok((await w.cleanup({ keepData: false })).unresolved.length);
    assert.deepEqual((await w.cleanup(cleanup)).unresolved, []);
    assert.deepEqual([w.bare(), w.world.volumes.length], [true, 0]);
    assert.equal(w.access.record!.state, 'pending');
    assert.doesNotThrow(() => restorable(w));
    await installsFresh(w);
  }
});

test("a restore's install that a restart cut before its install record: cleaned up, and the same restore still runs", async () => {
  const w = world('ready', { record: null });
  w.world.lease = null;
  assert.deepEqual((await w.cleanup({ keepData: false, force: true, forRestore: true })).unresolved, []);
  assert.deepEqual([w.world.instances, w.world.volumes], [[], []]);
  assert.equal(w.access.record!.state, 'ready');
  assert.doesNotThrow(() => restorable(w));
  await installsFresh(w);
  // Also when nothing of it had been made yet.
  const early = world('ready', { record: null, instances: [], volumes: [] });
  early.world.lease = null;
  assert.deepEqual((await early.cleanup({ keepData: false, force: true, forRestore: true })).unresolved, []);
  assert.doesNotThrow(() => restorable(early));
});

test("a restore's install that a restart cut after its install record: nothing of it is left, and the same restore still runs", async () => {
  const w = world('ready', { record: installing({ recoveryPreserveData: true,
    storageVolumes: [{ name: 'ye-notes-app-main-data', pool: 'default', installationId: ID }] }) });
  assert.deepEqual((await w.cleanup({ keepData: false, force: true, forRestore: true })).unresolved, []);
  assert.deepEqual([w.bare(), w.world.volumes], [true, []]);
  assert.equal(w.access.record!.state, 'ready');
  assert.doesNotThrow(() => restorable(w));
  await installsFresh(w);
});

test("the owner removes the app after a restore's removal failed: its record is closed as ever", async () => {
  const w = world('pending', { record: removing(true), fail: { dns: 1 } });
  assert.ok((await w.cleanup({ keepData: false })).unresolved.length);
  assert.equal(w.access.record!.state, 'pending');
  // What the owner's removal writes first (uninstaller.ts; market-installed-safety.spec.ts); a step of it fails too.
  w.world.record = removing(false);
  assert.deepEqual((await w.cleanup({ keepData: false })).unresolved, []);
  assert.deepEqual([w.access.record!.state, w.bare()], ['deleted', true]);
});
