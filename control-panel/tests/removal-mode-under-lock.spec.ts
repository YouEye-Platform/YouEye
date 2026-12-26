/**
 * The reconcile pass finishes an unfinished removal only in the mode the user asked
 * last, read under the locks, never from the snapshot it took before them; it leaves the removal to a removal request
 * that is running or waiting; and a failed attempt's end mark or a new request's mode is computed from the lease as
 * read inside the IPAM write lock, so a keep request recorded lock-free in between is never overwritten.
 *
 * The real app-network.ts runs here (as in app-network-noop.spec.ts) against an in-memory IPAM state and a fake Incus.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as ipam from '../src/lib/incus/app-network-ipam';
import * as equality from '../src/lib/incus/config-equality';
import * as caddy from '../src/lib/incus/app-network-caddy-nic';
import * as nicIpv6 from '../src/lib/incus/nic-ipv6';
import * as keptReads from '../src/lib/incus/kept-reads';
const require = createRequire(import.meta.url);

type Lease = { appId: string; bridgeId: number; bridgeName: string; cidr: string; gateway: string; state: string;
  operationId: string; failure?: { stage: string; message: string; observedAt: string } };

function harness(stage: string, options: { state?: string; lifecycleState?: string; interrupted?: () => boolean } = {}) {
  const lease: Lease = { appId: 'sonarr', bridgeId: 1, bridgeName: 'yeapp1', cidr: '10.76.0.0/27', gateway: '10.76.0.1',
    state: options.state ?? 'cleanup_pending', operationId: 'op-1', failure: { stage, message: 'Cleanup did not reach all verified postconditions', observedAt: 'then' } };
  const disk = { leases: [lease] } as { leases: Lease[] };
  const hooks: { beforeLifecycleWork?: () => void; insideMutate?: (state: { leases: Lease[] }) => void } = {};
  const cleanups: Array<{ appId: string; keepData?: boolean }> = [];
  const cleanupTimes: Array<number | undefined> = [];
  const ok = (metadata: unknown) => ({ type: 'sync', status_code: 200, metadata });
  const mocks: Record<string, unknown> = {
    './server': { incusRequest: async (method: string, url: string) => {
      if (method === 'GET' && url === '/1.0/networks') return ok([]);
      if (method === 'GET' && url === '/1.0/instances/youeye-control') {
        return ok({ devices: { 'youeye-host-ipv4-routes': { type: 'disk', source: '/proc/net/route', path: '/host/proc/net/route', readonly: 'true' } } });
      }
      throw new Error(`Unexpected Incus request ${method} ${url}`);
    } },
    './config-equality': equality,
    './kept-reads': keptReads, './instance-round': { listInstancesByName: async () => null },
    './app-network-caddy-nic': caddy,
    // Closed: the gate's own spec is boot-start-order.spec.ts.
    './nic-ipv6': { ...nicIpv6, nicIpv6Gate: async () => ({ allowed: false, noIpv6Networks: new Set<string>() }) },
    './static-ips': { getSystemStaticIP: async () => '192.0.2.11' },
    'fs/promises': { readFile: async (p: string) => p.endsWith('route') ? 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n' : '{}' },
    'yaml': { parse: JSON.parse },
    './app-network-ipam': {
      ...ipam,
      readIpamState: async () => structuredClone(disk),
      mutateIpamState: async (_options: unknown, mutation: (state: { leases: Lease[] }) => unknown) => {
        const state = structuredClone(disk);
        hooks.insideMutate?.(state);
        const result = await mutation(state);
        disk.leases = state.leases;
        return result;
      },
      withAppNetworkOperationLock: async (_app: string, _operation: string, fn: () => Promise<unknown>) => fn(),
    },
    '@/lib/market/update-admission': {
      AppLifecycleAdmissionError: class extends Error {},
      isUserOperationWaiting: () => false,
      withAppLifecycle: async (_app: string, fn: () => Promise<unknown>) => { hooks.beforeLifecycleWork?.(); return fn(); },
    },
    '@/lib/health/issues': { resolveIssue: async () => {}, observeIssue: async () => {} },
    // The box's names on each bridge (box-names-dns.ts): none here.
    '../apps/box-names-dns': { readBoxNameAddresses: async () => [] },
    '@/lib/market/install-tracker': { describeErrorChainForLog: (error: unknown) => String(error) },
    '../market/install-tracker': { getAllActiveInstalls: () => [], isInterruptedInstallCleanupPending: () => options.interrupted?.() ?? false },
    '../market/metadata': { readInstallMetadata: async (appId: string) => (options.lifecycleState === 'installing'
      ? { appId, lifecycleState: 'installing', containers: [] }
      : { appId, lifecycleState: 'installed', cleanupPending: true, containers: [] }) },
    '../market/reconciler': { cleanupAppByScan: async (appId: string, options: { keepData?: boolean }, requestedAt?: number) => {
      cleanups.push({ appId, keepData: options?.keepData });
      cleanupTimes.push(requestedAt);
      return { repaired: [], unresolved: [] };
    } },
  };
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync('src/lib/incus/app-network.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, {
    exports, structuredClone, process: { env: {} }, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
    require(name: string) { if (name in mocks) return mocks[name]; if (['crypto', 'path', 'node:async_hooks'].includes(name)) return require(name); return {}; },
  });
  return { api: exports, disk, hooks, cleanups, cleanupTimes };
}

test('BLOCKER order: a failed delete attempt, the pass\'s snapshot, then a --keep-data request that stopped early: the pass keeps the data', async () => {
  const h = harness('uninstall-delete-data');
  // The keep request runs between the pass's snapshot and its admission: it records keep and stops early (say at
  // verifyAdmissionCleanup), before anything is retained, so keptDataRefusal has nothing to catch.
  h.hooks.beforeLifecycleWork = () => { h.disk.leases[0].failure = { stage: 'uninstall-keep-data', message: 'The removal was asked again', observedAt: 'now' }; };
  const result = await h.api.reconcileAppNetworks();
  assert.deepEqual(JSON.parse(JSON.stringify(result.unresolved)), []);
  assert.deepEqual(h.cleanups, [{ appId: 'sonarr', keepData: true }], 'finished as keep-data, the last request');
});

test('without a newer request the pass finishes in the recorded mode (delete-data stays delete-data)', async () => {
  const h = harness('uninstall-delete-data');
  await h.api.reconcileAppNetworks();
  assert.deepEqual(h.cleanups, [{ appId: 'sonarr', keepData: false }]);
  const keep = harness('scan-cleanup-keep-data');
  await keep.api.reconcileAppNetworks();
  assert.deepEqual(keep.cleanups, [{ appId: 'sonarr', keepData: true }]);
});

test('a removal request running or waiting for the locks: the pass leaves the removal to it', async () => {
  const h = harness('uninstall-delete-data');
  let during: unknown[] | undefined;
  await h.api.withRemovalRequest('sonarr', async () => {
    assert.equal(h.api.isRemovalRequested('sonarr'), true);
    await h.api.reconcileAppNetworks();
    during = [...h.cleanups];
  });
  assert.deepEqual(during, [], 'nothing finished while the request ran');
  assert.equal(h.api.isRemovalRequested('sonarr'), false, 'the request ended');
  await h.api.reconcileAppNetworks();
  assert.deepEqual(h.cleanups, [{ appId: 'sonarr', keepData: false }], 'finished on a later pass');
  // A request that throws ends too.
  await assert.rejects(h.api.withRemovalRequest('sonarr', async () => { throw new Error('busy'); }), /busy/);
  assert.equal(h.api.isRemovalRequested('sonarr'), false);
});

test('a failing attempt\'s end mark reads the lease inside the write lock: a keep recorded after its first read stays', async () => {
  const h = harness('uninstall-delete-data');
  // Between markAppNetworkCleanupPending's first read and its write, a keep request records keep (lock-free).
  h.hooks.insideMutate = (state) => { state.leases[0].failure = { stage: 'uninstall-keep-data', message: 'asked again', observedAt: 'now' }; };
  await h.api.markAppNetworkCleanupPending('sonarr', 'scan-cleanup-delete-data', 'instance remains');
  assert.equal(h.disk.leases[0].failure?.stage, 'uninstall-keep-data');
  // Without the keep in between, the failed attempt's own mode is written.
  const plain = harness('delete');
  await plain.api.markAppNetworkCleanupPending('sonarr', 'scan-cleanup-delete-data', 'instance remains');
  assert.equal(plain.disk.leases[0].failure?.stage, 'scan-cleanup-delete-data');
  // A lease released meanwhile: nothing is written, null comes back.
  const gone = harness('uninstall-delete-data');
  gone.hooks.insideMutate = (state) => { state.leases = []; };
  assert.equal(await gone.api.markAppNetworkCleanupPending('sonarr', 'uninstall-delete-data', 'x'), null);
  assert.deepEqual(gone.disk.leases, []);
});

test('recordRemovalMode takes the operation and the stage from the lease read inside the write lock', async () => {
  const h = harness('uninstall-delete-data');
  h.hooks.insideMutate = (state) => { state.leases[0].operationId = 'op-2'; };
  await h.api.recordRemovalMode('sonarr', true);
  assert.equal(h.disk.leases[0].failure?.stage, 'uninstall-keep-data');
  assert.equal(h.disk.leases[0].operationId, 'op-2', 'never an older read\'s operation');
  // A keep already recorded by the time of the write is written again with its own time: a removal that started
  // before this keep compares that time. A delete over a delete changes nothing.
  const same = harness('uninstall-delete-data');
  same.hooks.insideMutate = (state) => { state.leases[0].failure = { stage: 'uninstall-keep-data', message: 'asked again', observedAt: 'earlier' }; };
  const before = Date.now();
  await same.api.recordRemovalMode('sonarr', true);
  assert.equal(same.disk.leases[0].failure?.stage, 'uninstall-keep-data');
  assert.ok(Date.parse(same.disk.leases[0].failure!.observedAt) >= before, 'a fresh time');
  const sameDelete = harness('uninstall-delete-data');
  assert.equal(await sameDelete.api.recordRemovalMode('sonarr', false), true);
  assert.equal(sameDelete.disk.leases[0].failure?.observedAt, 'then', 'left as it is');
  // Released meanwhile: nothing is written.
  const gone = harness('uninstall-delete-data');
  gone.hooks.insideMutate = (state) => { state.leases = []; };
  await gone.api.recordRemovalMode('sonarr', true);
  assert.deepEqual(gone.disk.leases, []);
});

// ─── a keep asked during a running delete ───────────────────────────────────────────────────────────────────

/** A first delete-data attempt is running: the lease is still active. */
function activeHarness() {
  const h = harness('unused');
  h.disk.leases[0].state = 'active';
  delete h.disk.leases[0].failure;
  return h;
}

test('(1b) a keep during an active attempt is stored; the attempt fails: the lease says uninstall-keep-data', async () => {
  const h = activeHarness();
  assert.equal(await h.api.recordRemovalMode('sonarr', true), true, 'recorded');
  const asked = (h.disk.leases[0] as any).keepRequestedAt;
  assert.ok(Number.isFinite(Date.parse(asked)), 'an ISO time');
  assert.equal(h.disk.leases[0].state, 'active', 'the running attempt keeps its lease');
  await h.api.markAppNetworkCleanupPending('sonarr', 'uninstall-delete-data', 'data kept');
  assert.equal(h.disk.leases[0].state, 'cleanup_pending');
  assert.equal(h.disk.leases[0].failure?.stage, 'uninstall-keep-data', 'the keep wins over the attempt\'s delete-data');
  assert.equal('keepRequestedAt' in h.disk.leases[0], false, 'consumed by the end mark');
  // The pass then finishes it keeping the data.
  await h.api.reconcileAppNetworks();
  assert.deepEqual(h.cleanups, [{ appId: 'sonarr', keepData: true }]);
  // The same from the scan cleanup's own stage.
  const scan = activeHarness();
  await scan.api.recordRemovalMode('sonarr', true);
  await scan.api.markAppNetworkCleanupPending('sonarr', 'scan-cleanup-delete-data', 'x');
  assert.equal(scan.disk.leases[0].failure?.stage, 'scan-cleanup-keep-data');
  // Without a keep, the attempt's own mode.
  const plain = activeHarness();
  await plain.api.markAppNetworkCleanupPending('sonarr', 'uninstall-delete-data', 'x');
  assert.equal(plain.disk.leases[0].failure?.stage, 'uninstall-delete-data');
});

test('(1b) a later admitted delete-data clears an older keep; a keep newer than the delete\'s start stays', async () => {
  const h = activeHarness();
  (h.disk.leases[0] as any).keepRequestedAt = '2026-11-26T10:00:00.000Z';
  assert.equal(await h.api.recordRemovalMode('sonarr', false, { since: Date.parse('2026-11-26T11:00:00.000Z') }), true);
  assert.equal('keepRequestedAt' in h.disk.leases[0], false, 'cleared: the delete is the user\'s latest');
  await h.api.markAppNetworkCleanupPending('sonarr', 'uninstall-delete-data', 'x');
  assert.equal(h.disk.leases[0].failure?.stage, 'uninstall-delete-data', 'never turned into keep by a stale flag');
  // A keep asked after the delete request started (lock-free, while it ran): the delete does not clear it.
  const newer = activeHarness();
  (newer.disk.leases[0] as any).keepRequestedAt = '2026-11-26T12:00:00.000Z';
  assert.equal(await newer.api.recordRemovalMode('sonarr', false, { since: Date.parse('2026-11-26T11:00:00.000Z') }), false);
  assert.equal((newer.disk.leases[0] as any).keepRequestedAt, '2026-11-26T12:00:00.000Z');
  // The same on a pending lease: a keep-data mode recorded after the delete started stays.
  const pending = harness('uninstall-keep-data');
  pending.disk.leases[0].failure!.observedAt = '2026-11-26T12:00:00.000Z';
  await pending.api.recordRemovalMode('sonarr', false, { since: Date.parse('2026-11-26T11:00:00.000Z') });
  assert.equal(pending.disk.leases[0].failure?.stage, 'uninstall-keep-data');
  // An older keep-data mode is replaced, and a pending lease's stale flag goes with it.
  const older = harness('uninstall-keep-data');
  older.disk.leases[0].failure!.observedAt = '2026-11-26T10:00:00.000Z';
  (older.disk.leases[0] as any).keepRequestedAt = '2026-11-26T10:00:00.000Z';
  await older.api.recordRemovalMode('sonarr', false, { since: Date.parse('2026-11-26T11:00:00.000Z') });
  assert.equal(older.disk.leases[0].failure?.stage, 'uninstall-delete-data');
  assert.equal('keepRequestedAt' in older.disk.leases[0], false);
});

test('(1b) a keep is not recorded where there is nothing to record on (an install running, or no lease)', async () => {
  const reserved = activeHarness();
  reserved.disk.leases[0].state = 'reserved';
  assert.equal(await reserved.api.recordRemovalMode('sonarr', true), false);
  assert.equal('keepRequestedAt' in reserved.disk.leases[0], false);
  const none = activeHarness();
  none.disk.leases = [];
  assert.equal(await none.api.recordRemovalMode('sonarr', true), false);
  // On a pending lease the keep is its mode: recorded.
  const pending = harness('uninstall-delete-data');
  assert.equal(await pending.api.recordRemovalMode('sonarr', true), true);
  assert.equal(pending.disk.leases[0].failure?.stage, 'uninstall-keep-data');
});

test('(1a) keepAskedSince: a keep-data mode, or a keep asked after the run started; an unreadable store keeps the data', async () => {
  const startedAt = Date.parse('2026-11-26T11:00:00.000Z');
  const h = activeHarness();
  assert.equal(await h.api.keepAskedSince('sonarr', startedAt), false, 'nothing asked');
  (h.disk.leases[0] as any).keepRequestedAt = '2026-11-26T10:00:00.000Z';
  assert.equal(await h.api.keepAskedSince('sonarr', startedAt), false, 'asked before this run: not for it');
  (h.disk.leases[0] as any).keepRequestedAt = '2026-11-26T11:00:01.000Z';
  assert.equal(await h.api.keepAskedSince('sonarr', startedAt), true);
  // A pending lease's keep-data mode counts from the time it was recorded: one recorded before this run was replaced
  // by it, read by the pass as its mode, or is an interrupted install's, which its cleanup ignores.
  const pendingKeep = harness('uninstall-keep-data');
  pendingKeep.disk.leases[0].failure!.observedAt = '2026-11-26T11:00:02.000Z';
  assert.equal(await pendingKeep.api.keepAskedSince('sonarr', startedAt), true, 'a keep-data mode recorded since');
  pendingKeep.disk.leases[0].failure!.observedAt = '2026-11-26T10:59:59.000Z';
  assert.equal(await pendingKeep.api.keepAskedSince('sonarr', startedAt), false, 'an older keep-data mode');
  assert.equal(await harness('uninstall-keep-data').api.keepAskedSince('sonarr', startedAt), false, 'an unreadable time is no keep since');
  assert.equal(await harness('scan-cleanup-delete-data').api.keepAskedSince('sonarr', startedAt), false);
  const none = activeHarness();
  none.disk.leases = [];
  assert.equal(await none.api.keepAskedSince('sonarr', startedAt), false, 'no lease, nothing asked');
  const broken = activeHarness();
  Object.defineProperty(broken.disk, 'leases', { get() { throw new Error('IPAM store is corrupt'); } });
  assert.equal(await broken.api.keepAskedSince('sonarr', startedAt), true, 'never deleted on a guess');
});

test('(1) a refused keep carries whether it was recorded, for the busy reply', () => {
  const h = activeHarness();
  const error = new Error('busy');
  assert.equal(h.api.keepRecordedOf(error), undefined, 'a delete-data request says nothing');
  h.api.noteKeepRecorded(error, true);
  assert.equal(h.api.keepRecordedOf(error), true);
  h.api.noteKeepRecorded(error, false);
  assert.equal(h.api.keepRecordedOf(error), false);
  assert.equal(h.api.keepRecordedOf('not an error'), undefined);
});

test('(review) a keep is newer than a removal by when each was asked, not by when the removal got the locks', async () => {
  // The requests take their time before the lock wait (up to 30 s) and hand it to the run.
  const uninstaller = readFileSync('src/lib/market/uninstaller.ts', 'utf8');
  assert.match(uninstaller, /const requestedAt = Date\.now\(\);\s*return withRemovalRequest\(appId,/);
  assert.match(uninstaller, /uninstallAppLocked\(appId, options, requestedAt\)/);
  assert.match(uninstaller, /const startedAt = requestedAt;/);
  const reconciler = readFileSync('src/lib/market/reconciler.ts', 'utf8');
  assert.match(reconciler, /requestedAt = Date\.now\(\),\s*\): Promise<ReconcileResult> \{/);
  assert.match(reconciler, /const startedAt = requestedAt;/);
  // The reconcile pass hands over the time it read the mode from, taken before that read.
  const h = harness('uninstall-delete-data');
  const before = Date.now();
  await h.api.reconcileAppNetworks();
  assert.deepEqual(h.cleanups, [{ appId: 'sonarr', keepData: false }]);
  const at = h.cleanupTimes[0]!;
  assert.ok(Number.isFinite(at) && at >= before && at <= Date.now(), String(at));
});

test('(review) the end mark keeps the time a keep was asked, so a delete asked later is not taken for older', async () => {
  // A keep asked while the lease was active: the keep-data mode gets the keep's time, not the mark's.
  const active = activeHarness();
  (active.disk.leases[0] as any).keepRequestedAt = '2026-11-26T10:00:00.000Z';
  await active.api.markAppNetworkCleanupPending('sonarr', 'uninstall-delete-data', 'x');
  assert.equal(active.disk.leases[0].failure?.stage, 'uninstall-keep-data');
  assert.equal(active.disk.leases[0].failure?.observedAt, '2026-11-26T10:00:00.000Z');
  // A keep-data mode carried over from the pending lease keeps its time.
  const pending = harness('uninstall-keep-data');
  pending.disk.leases[0].failure!.observedAt = '2026-11-26T10:00:00.000Z';
  await pending.api.markAppNetworkCleanupPending('sonarr', 'scan-cleanup-delete-data', 'x');
  assert.equal(pending.disk.leases[0].failure?.stage, 'uninstall-keep-data');
  assert.equal(pending.disk.leases[0].failure?.observedAt, '2026-11-26T10:00:00.000Z');
  // So a delete asked at 11:00, admitted after that mark, is the latest request and replaces the keep.
  assert.equal(await pending.api.recordRemovalMode('sonarr', false, { since: Date.parse('2026-11-26T11:00:00.000Z') }), true);
  assert.equal(pending.disk.leases[0].failure?.stage, 'uninstall-delete-data');
  // A mark that writes delete-data, or a new keep-data stage over a delete, gets the mark's own time.
  const plain = harness('uninstall-delete-data');
  const before = Date.now();
  await plain.api.markAppNetworkCleanupPending('sonarr', 'uninstall-keep-data', 'x');
  assert.ok(Date.parse(plain.disk.leases[0].failure!.observedAt) >= before);
});

test('an install a Control Panel restart cut: its lease is left to its own cleanup, which waits out the create', async () => {
  // At start the install's record says its cleanup is pending (recoverInterruptedInstalls); the cleanup runs in the
  // background and waits out a create Incus may still be running. The same reconcile's network pass must not remove
  // the network and the record first: that comes back clean and lifts the install's block while the create runs on.
  let interrupted = true;
  const reserved = harness('', { state: 'reserved', lifecycleState: 'installing', interrupted: () => interrupted });
  delete reserved.disk.leases[0].failure;
  const first = await reserved.api.reconcileAppNetworks();
  assert.deepEqual(JSON.parse(JSON.stringify(first.unresolved)), []);
  assert.deepEqual(reserved.cleanups, [], 'nothing removed while the interrupted cleanup is pending');
  assert.equal(reserved.disk.leases[0].state, 'reserved', 'the lease is not touched either');
  // A lease the install's rollback had marked pending: the same.
  const pending = harness('reconcile-interrupted-reservation', { lifecycleState: 'installing', interrupted: () => true });
  await pending.api.reconcileAppNetworks();
  assert.deepEqual(pending.cleanups, []);
  // Once that cleanup is done (or a forced removal ran), a reservation nobody owns is the pass's again.
  interrupted = false;
  await reserved.api.reconcileAppNetworks();
  assert.deepEqual(reserved.cleanups, [{ appId: 'sonarr', keepData: true }]);
  assert.equal(reserved.disk.leases[0].state, 'cleanup_pending');
});

test('a keep remains visible through verification after network release, only for this removal', async () => {
  const h = activeHarness();
  const since = Date.now();
  await h.api.withRemovalRequest('sonarr', async () => {
    h.disk.leases = [];
    await h.api.withRemovalRequest('sonarr', () => h.api.recordRemovalMode('sonarr', true));
    assert.equal(await h.api.keepAskedSince('sonarr', since), true);
  });
  assert.equal(await h.api.keepAskedSince('sonarr', since), false);
});
