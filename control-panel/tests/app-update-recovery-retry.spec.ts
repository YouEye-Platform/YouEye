/**
 * An app update cut off by a power loss is recovered at the next start, often before Incus answers. That try failing
 * says nothing about the app: it is made again in the background, and only the last one (or another cause) alarms.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import * as admission from '../src/lib/market/update-admission';
import * as executorLock from '../src/lib/market/update-executor-lock';
import { AppUpdateJournalStore, updateResourceKey, type NewAppUpdate, type UpdateResource } from '../src/lib/market/update-journal';
import { transient } from '../src/lib/market/startup-failure';
import { startMarket } from '../src/lib/market/queue-startup';
import * as transaction from '../src/lib/market/update-transaction';
import { incusNotAnswering } from '../src/lib/incus/unanswered';
import { IncusOperationError, waitForIncusOperation, type IncusAnswer } from '../src/lib/incus/operations';
import { load } from './fixtures/market-world';

const hash = 'a'.repeat(64);

/** `unchanged`: the update ended while its app was being stopped, before it changed anything. */
function receipt(store: AppUpdateJournalStore, appId = 'fixture', committed = false, unchanged = false) {
  const resources: UpdateResource[] = [
    { kind: 'app', scope: 'market', name: appId, ownerAppId: appId, mutable: false },
    { kind: 'container', scope: 'incus', name: `app-${appId}`, ownerAppId: appId, mutable: true },
  ];
  const input: NewAppUpdate = {
    appId, source: { manifestSHA256: hash, artifactSHA256: [hash] }, target: { manifestSHA256: hash, artifactSHA256: [hash] },
    resources, originalRunning: { [`app-${appId}`]: true }, metadataBeforeSHA256: hash,
  };
  const lease = store.create(input);
  lease.transition('quiescing');
  if (unchanged) {
    lease.intent('quiesce-writers');
    lease.release();
    return lease.snapshot().id;
  }
  lease.transition('checkpointing');
  lease.checkpoint({ resource: updateResourceKey(resources[1]), method: 'runtime-copy', reference: 'point', sha256: hash,
    verifiedAt: new Date().toISOString() });
  lease.transition('prepared');
  lease.transition('applying');
  lease.intent('allow-migration-database');
  lease.complete('allow-migration-database');
  if (committed) {
    lease.transition('verifying');
    lease.commit(hash, 'fixture verified');
  }
  lease.release();
  return lease.snapshot().id;
}

const socketTimeout = () => new Error('Socket error: Socket timeout');

/** `restore` runs once per try, with the number of the try; the clock of the background tries is `sleeps`. */
function world(t: TestContext, restore: (attempt: number) => Promise<void> | void) {
  const directory = mkdtempSync(path.join(tmpdir(), 'youeye-recovery-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new AppUpdateJournalStore(directory);
  const issues: string[] = [];
  const open = new Set<string>();
  const sleeps: number[] = [];
  const hooks: { sleep: (ms: number) => Promise<void> | void; ready: () => Promise<void>; look: () => Promise<boolean> } = {
    sleep() {}, ready: async () => {}, look: async () => true };
  let attempts = 0;
  class Provider {
    async restore() { await restore(++attempts); }
    async verifyRestored() {}
    async fenceRecovery() { await restore(attempts); }
    async reopen() {}
    async cleanup() {}
  }
  const operations = (extra: Record<string, unknown> = {}) => load('src/lib/market/update-operations.ts', {
    './startup-failure': { transient }, './install-tracker': { logOperationFailure() {} },
    './update-admission': { ...admission, appUpdateJournalStore: () => store },
    './update-executor-lock': executorLock, './update-transaction': transaction,
    './update-provider': { IncusAppUpdateProvider: Provider, clearRecoveryLabels: async () => {} },
    '../pointer/release-metadata': {}, './update-release-metadata': {},
    '@/lib/health/issues': {
      observeIssue: async (issue: { id: string; body: string }) => { issues.push(issue.body); open.add(issue.id); },
      resolveIssue: async (id: string) => { open.delete(id); },
    },
    ...extra,
  });
  const deps = { sleep: async (ms: number) => { sleeps.push(ms); await hooks.sleep(ms); }, incusReady: () => hooks.ready(),
    boxReady: () => hooks.look() };
  return { directory, store, issues, open, sleeps, hooks, operations, deps, attempts: () => attempts, restore: () => restore(++attempts) };
}

test('two Incus timeouts, then an answer: no alarm, the receipt is finished, and the start and other apps went on', async t => {
  const w = world(t, attempt => { if (attempt <= 2) throw socketTimeout(); });
  const id = receipt(w.store);
  const operations = w.operations();
  let release!: () => void;
  const asleep = new Promise<void>(resolve => { release = resolve; });
  w.hooks.sleep = () => asleep;
  const queue: string[] = [];
  const started = await startMarket(() => operations.reconcileAppUpdateOperations(w.deps), async () => { queue.push('started'); }, {
    ready: async () => null, now: () => 0, sleep: async () => { throw new Error('the start must not wait'); },
    stop: message => { queue.push(message); }, report: async () => {},
  });
  assert.equal(started, true);
  assert.deepEqual(queue, ['started'], 'the app queue runs while the recovery waits');
  // Another app is let in meanwhile; this one stays blocked by its receipt.
  assert.equal(await admission.withAppLifecycle('other', () => 'installed', { store: w.store }), 'installed');
  await assert.rejects(admission.withAppLifecycle('fixture', () => 'installed', { store: w.store }), /unfinished update/);
  assert.deepEqual(w.issues, []);
  release();
  await Promise.all(operations.pendingRecoveryRetries());
  assert.equal(w.attempts(), 3);
  assert.deepEqual(w.sleeps, [30_000, 60_000]);
  assert.deepEqual(w.issues, []);
  assert.equal(w.store.read(id).cleanupComplete, true);
  assert.equal(operations.pendingRecoveryRetries().length, 0);
  assert.equal(await admission.withAppLifecycle('fixture', () => 'installed', { store: w.store }), 'installed');
});

test('Incus never answers: one alarm, after the last try', async t => {
  const w = world(t, () => { throw socketTimeout(); });
  const id = receipt(w.store);
  const operations = w.operations();
  // Also when it is not even ready: such a try never reaches the app.
  let ready = 0;
  w.hooks.ready = async () => {
    if (++ready === 2) throw new Error('Incus authenticated API readiness exhausted (TIMEOUT); check Incus and retry reconciliation');
  };
  w.hooks.sleep = () => { assert.deepEqual(w.issues, []); };
  await operations.reconcileAppUpdateOperations(w.deps);
  await Promise.all(operations.pendingRecoveryRetries());
  assert.deepEqual(w.sleeps, [30_000, 60_000, 120_000, 240_000, 480_000]);
  assert.equal(w.attempts(), 5);
  assert.equal(w.issues.length, 1);
  assert.match(w.issues[0], /Press Retry recovery in Settings → Apps, or run youeye app recover fixture/);
  assert.equal(w.store.read(id).phase, 'recovery_required');
});

test('another cause alarms at once, at the start and in a later try', async t => {
  const first = world(t, () => { throw new Error('Runtime checkpoint network isolation did not verify'); });
  receipt(first.store);
  const operations = first.operations();
  await operations.reconcileAppUpdateOperations(first.deps);
  assert.equal(operations.pendingRecoveryRetries().length, 0);
  assert.equal(first.issues.length, 1);
  const later = world(t, attempt => { throw attempt === 1 ? socketTimeout() : new Error('Invalid saved database security'); });
  receipt(later.store);
  const second = later.operations();
  await second.reconcileAppUpdateOperations(later.deps);
  await Promise.all(second.pendingRecoveryRetries());
  assert.deepEqual(later.sleeps, [30_000]);
  assert.equal(later.issues.length, 1);
});

const startTimeout = () => new IncusOperationError('Starting app-fixture did not finish within 60 s', 'timeout');
const proxyDown = () => new Error('connect ECONNREFUSED 10.0.0.2:2019');
const proxyOff = () => new Error('connect EHOSTUNREACH 10.0.0.2:2019');
const databaseStopped = () => new Error('App PostgreSQL checkpoint: engine-stopped-start-after-journal');
const databaseRefuses = () => new Error('App PostgreSQL checkpoint: execution-failed');

test('a container that starts slowly: tried again, no alarm, also on a box that is ready', async t => {
  const wrapped = (cause: Error) => new Error('The app could not be restored', { cause });
  for (const failures of [[startTimeout], [socketTimeout, startTimeout], [() => wrapped(startTimeout())]]) {
    const w = world(t, attempt => { if (attempt <= failures.length) throw failures[attempt - 1](); });
    const id = receipt(w.store);
    const operations = w.operations();
    await operations.reconcileAppUpdateOperations(w.deps);
    assert.deepEqual(w.issues, []);
    await Promise.all(operations.pendingRecoveryRetries());
    assert.deepEqual(w.sleeps, [30_000, 60_000].slice(0, failures.length));
    assert.deepEqual(w.issues, []);
    assert.equal(w.store.read(id).cleanupComplete, true);
  }
});

test('the box was not ready at the look before a try: whatever failed in it is tried again, no alarm', async t => {
  const noAnswer = async () => { throw new Error('no answer'); };
  for (const [failures, looks] of [
    [[proxyOff], [false]], [[proxyDown], [false]], [[databaseRefuses], [false]], [[databaseStopped], [false]],
    [[() => new Error('Invalid saved database security')], [false]],
    [[socketTimeout, proxyOff], [true, false]], [[socketTimeout, databaseRefuses], [true, false]],
    [[proxyOff], [noAnswer]],
  ] as [(() => Error)[], (boolean | (() => Promise<boolean>))[]][]) {
    const w = world(t, attempt => { if (attempt <= failures.length) throw failures[attempt - 1](); });
    const id = receipt(w.store);
    const operations = w.operations();
    let look = 0;
    w.hooks.look = async () => {
      assert.equal(w.attempts(), look, 'the look comes before the try');
      const answer = looks[look++] ?? true;
      return typeof answer === 'function' ? answer() : answer;
    };
    await operations.reconcileAppUpdateOperations(w.deps);
    assert.deepEqual(w.issues, []);
    await Promise.all(operations.pendingRecoveryRetries());
    assert.deepEqual(w.sleeps, [30_000, 60_000].slice(0, failures.length));
    assert.deepEqual(w.issues, []);
    assert.equal(w.store.read(id).cleanupComplete, true);
  }
});

test('the box was ready at the look: the database refusing, or the web server gone, alarms at once', async t => {
  for (const failure of [databaseRefuses(), databaseStopped(), proxyOff(), proxyDown()]) {
    const w = world(t, () => { throw failure; });
    receipt(w.store);
    const operations = w.operations();
    await operations.reconcileAppUpdateOperations(w.deps);
    assert.equal(operations.pendingRecoveryRetries().length, 0, failure.message);
    assert.equal(w.issues.length, 1, failure.message);
  }
});

test('the box is never ready and every try fails: one alarm, after the last try', async t => {
  const w = world(t, () => { throw databaseRefuses(); });
  receipt(w.store);
  const operations = w.operations();
  w.hooks.look = async () => false;
  w.hooks.sleep = () => { assert.deepEqual(w.issues, []); };
  await operations.reconcileAppUpdateOperations(w.deps);
  await Promise.all(operations.pendingRecoveryRetries());
  assert.deepEqual(w.sleeps, [30_000, 60_000, 120_000, 240_000, 480_000]);
  assert.equal(w.attempts(), 6);
  assert.equal(w.issues.length, 1);
});

test('the look: Incus answers and has started its containers, the web server and the database answer', async () => {
  const { boxReady } = await import('../src/lib/market/box-ready');
  const running = [{ name: 'youeye-caddy', status: 'Running' }, { name: 'youeye-postgres', status: 'Running' },
    { name: 'app-off', status: 'Stopped', config: { 'boot.autostart': 'false' } }];
  const never = () => new Promise<never>(() => {});
  const parts = { instances: async () => running, proxyAnswers: async () => true, databaseAnswers: async () => true };
  assert.equal(await boxReady(parts), true);
  assert.equal(await boxReady({ ...parts, instances: async () => running.filter(i => i.name !== 'youeye-postgres'),
    databaseAnswers: async () => { throw new Error('there is no database to ask'); } }), true);
  for (const [why, missing] of Object.entries({
    'a container still to be started': { instances: async () => [...running, { name: 'app-late', status: 'Stopped', config: { 'boot.autostart': 'true' } }] },
    'the web server unreachable': { proxyAnswers: async () => false },
    'the web server failing': { proxyAnswers: async () => { throw proxyOff(); } },
    'the database refusing': { databaseAnswers: async () => false },
    'the database container off': { instances: async () => [running[0], { name: 'youeye-postgres', status: 'Stopped' }] },
    'Incus failing': { instances: async () => { throw socketTimeout(); } },
    'Incus silent': { instances: never }, 'the web server silent': { proxyAnswers: never }, 'the database silent': { databaseAnswers: never },
  })) assert.equal(await boxReady({ ...parts, ...missing }, 50), false, why);
});

test('an operation that failed, another port refused, another database fault: an alarm at once', async t => {
  for (const failure of [new IncusOperationError('Starting app-fixture failed: no such device', 'failure'),
    new Error('connect ECONNREFUSED 10.0.0.2:5432'), new Error('App PostgreSQL checkpoint: writer-closure-unproven')]) {
    const w = world(t, () => { throw failure; });
    receipt(w.store);
    const operations = w.operations();
    await operations.reconcileAppUpdateOperations(w.deps);
    assert.equal(operations.pendingRecoveryRetries().length, 0, failure.message);
    assert.equal(w.issues.length, 1, failure.message);
  }
});

test('a System update that owns the platform at a later try holds it; it is no fault of the app', async t => {
  const w = world(t, attempt => { if (attempt === 1) throw socketTimeout(); });
  const id = receipt(w.store, 'fixture', true); // only its cleanup was left
  const operations = w.operations({
    './update-provider': { clearRecoveryLabels: async () => {}, IncusAppUpdateProvider: class {
      async reopen() {}
      async cleanup() { await w.restore(); }
    } },
  });
  const reservation = path.join(w.directory, 'core-reservation.json');
  w.hooks.sleep = () => {
    if (w.sleeps.length === 1) writeFileSync(reservation, JSON.stringify({
      schema: 'youeye.core-lifecycle.v1', request_id: 'update-1', manifest_sha256: hash }), { mode: 0o600 });
    else rmSync(reservation);
  };
  await operations.reconcileAppUpdateOperations(w.deps);
  await Promise.all(operations.pendingRecoveryRetries());
  assert.deepEqual(w.sleeps, [30_000, 30_000]);
  assert.deepEqual(w.issues, []);
  assert.equal(w.store.read(id).cleanupComplete, true);
});

test('a background try first waits until the containers of the start are up', async t => {
  for (const settled of [async () => ({ settled: true, pending: [] }), async () => { throw new Error('Incus instances unreadable'); }]) {
    const order: string[] = [];
    const w = world(t, attempt => { if (order.at(-1) !== `try ${attempt}`) order.push(`try ${attempt}`); if (attempt === 1) throw socketTimeout(); });
    receipt(w.store);
    const operations = w.operations({ '../incus/readiness': {
      waitForIncusReady: async () => { order.push('ready'); },
      waitForAutostartSettled: async () => { order.push('settled'); return settled(); },
    } });
    await operations.reconcileAppUpdateOperations({ sleep: w.deps.sleep, boxReady: w.deps.boxReady });
    await Promise.all(operations.pendingRecoveryRetries());
    assert.deepEqual(order, ['try 1', 'ready', 'settled', 'try 2']);
    assert.deepEqual(w.issues, []);
  }
});

test('the owner recovering or removing the app meanwhile wins', async t => {
  const w = world(t, attempt => { if (attempt === 1) throw socketTimeout(); });
  const id = receipt(w.store);
  const operations = w.operations();
  let letGo!: () => void;
  let owner: Promise<unknown> | undefined;
  w.hooks.sleep = async () => {
    // The owner's own recovery holds the app at the first background try, and has finished before the next.
    if (w.sleeps.length === 1) {
      owner = admission.withAppLifecycle('fixture', () => new Promise<void>(resolve => { letGo = resolve; }),
        { store: w.store, recoveryOperationId: id });
      await new Promise(resolve => setImmediate(resolve));
    } else {
      letGo();
      await owner;
      await operations.recoverAppUpdateOperation('fixture', id);
    }
  };
  await operations.reconcileAppUpdateOperations(w.deps);
  await Promise.all(operations.pendingRecoveryRetries());
  assert.equal(w.attempts(), 2, 'the start, then the owner: the background never repeats a finished recovery');
  assert.deepEqual(w.issues, []);
  assert.equal(w.store.read(id).cleanupComplete, true);
});

test('a removal the owner asked for meanwhile ends the background tries without an alarm', async t => {
  const w = world(t, () => { throw socketTimeout(); });
  const id = receipt(w.store);
  const operations = w.operations();
  w.hooks.sleep = async () => { await w.store.withExecutor(id, async lease => lease.requestRemoval()); };
  await operations.reconcileAppUpdateOperations(w.deps);
  await Promise.all(operations.pendingRecoveryRetries());
  assert.equal(w.attempts(), 1);
  assert.deepEqual(w.issues, []);
});

test('a removal asked for, or a recovery finished, while the try waits for Incus: no second recovery and no alarm', async t => {
  for (const meanwhile of ['removal', 'recovery'] as const) {
    const w = world(t, attempt => { if (attempt === 1) throw socketTimeout(); });
    const id = receipt(w.store);
    const operations = w.operations();
    w.hooks.ready = async () => {
      if (meanwhile === 'removal') await w.store.withExecutor(id, async lease => lease.requestRemoval());
      else {
        await operations.recoverAppUpdateOperation('fixture', id);
        receipt(w.store); // the app's next update, under way
      }
    };
    await operations.reconcileAppUpdateOperations(w.deps);
    await Promise.all(operations.pendingRecoveryRetries());
    assert.equal(w.attempts(), meanwhile === 'removal' ? 1 : 2, meanwhile);
    assert.deepEqual(w.issues, [], meanwhile);
  }
});

test('every way Incus drops a request, or an operation it was running, counts as not answering', async () => {
  const request = (error: string) => async () => { throw new Error(error); };
  for (const error of ['Socket error: connect ECONNREFUSED /var/lib/incus/unix.socket', 'Socket error: read ECONNRESET',
    'Socket error: Socket timeout', 'Incus response interrupted', 'Failed to parse Incus response']) {
    assert.equal(incusNotAnswering(new Error(error)), true, error);
    await assert.rejects(waitForIncusOperation('/1.0/operations/a', 600, 'Stopping', { request: request(error) }), (failure: Error) => {
      assert.match(failure.message, /^Stopping could not be followed: /);
      return incusNotAnswering(failure);
    });
  }
  // Incus did answer: the operation failed, or it refuses to tell.
  const answers = (answer: IncusAnswer) => ({ request: async () => answer });
  await assert.rejects(waitForIncusOperation('/1.0/operations/a', 600, 'Stopping',
    answers({ metadata: { status: 'Failure', err: 'no such device' } })), (failure: Error) => !incusNotAnswering(failure));
  await assert.rejects(waitForIncusOperation('/1.0/operations/a', 600, 'Stopping',
    answers({ type: 'error', error: 'not authorized' })), (failure: Error) => !incusNotAnswering(failure));
});

test('a Control Panel restart in between starts over', async t => {
  const w = world(t, attempt => { if (attempt === 1) throw socketTimeout(); });
  const id = receipt(w.store);
  const before = w.operations();
  // The first process ends while it waits.
  w.hooks.sleep = () => { throw new Error('process ended'); };
  await before.reconcileAppUpdateOperations(w.deps);
  await Promise.all(before.pendingRecoveryRetries());
  assert.equal(w.store.read(id).phase, 'recovery_required');
  await w.operations().reconcileAppUpdateOperations(w.deps);
  assert.equal(w.store.read(id).cleanupComplete, true);
  assert.deepEqual(w.issues, []);
});

test('an update that changed nothing: its app is started again in the background, whatever failed, with no alarm', async t => {
  const w = world(t, attempt => { if (attempt <= 2) throw new Error('app-fixture did not pass its health check'); });
  const id = receipt(w.store, 'fixture', false, true);
  const operations = w.operations();
  assert.equal(operations.resumeUnchangedApp(w.store.read(id), w.deps), true);
  assert.equal(operations.getAppUpdateOperation('fixture').recovering, true);
  await Promise.all(operations.pendingRecoveryRetries());
  assert.deepEqual(w.sleeps, [30_000, 60_000, 120_000]);
  assert.deepEqual(w.issues, []);
  assert.equal(w.store.read(id).cleanupComplete, true);
  assert.equal(operations.getAppUpdateOperation('fixture').recovering, false);
  // Finished: nothing to resume.
  assert.equal(operations.resumeUnchangedApp(w.store.read(id), w.deps), false);
});

test('an app that never comes back: the tries end, then one alarm; the same at a start of the Control Panel', async t => {
  for (const atStart of [false, true]) {
    const w = world(t, () => { throw new Error('app-fixture did not pass its health check'); });
    const id = receipt(w.store, 'fixture', false, true);
    const operations = w.operations();
    w.hooks.sleep = () => { assert.deepEqual(w.issues, []); };
    if (atStart) await operations.reconcileAppUpdateOperations(w.deps);
    else operations.resumeUnchangedApp(w.store.read(id), w.deps);
    await Promise.all(operations.pendingRecoveryRetries());
    assert.deepEqual(w.sleeps, [30_000, 60_000, 120_000, 240_000, 480_000]);
    assert.equal(w.issues.length, 1);
    assert.equal(operations.getAppUpdateOperation('fixture').recovering, false);
    assert.equal(w.store.read(id).phase, 'recovery_required');
  }
});

test('the owner is first: a recovery or removal of theirs in the meantime ends the tries', async t => {
  const w = world(t, attempt => { if (attempt === 1) throw new Error('not up'); });
  const id = receipt(w.store, 'fixture', false, true);
  const operations = w.operations();
  w.hooks.sleep = async () => {
    if (w.sleeps.length !== 2) return;
    await operations.recoverAppUpdateOperation('fixture', id);
  };
  operations.resumeUnchangedApp(w.store.read(id), w.deps);
  await Promise.all(operations.pendingRecoveryRetries());
  assert.equal(w.attempts(), 2);
  assert.deepEqual(w.issues, []);

  const removed = world(t, () => { throw new Error('not up'); });
  const other = receipt(removed.store, 'fixture', false, true);
  const second = removed.operations();
  removed.hooks.sleep = async () => {
    if (removed.sleeps.length === 2) await removed.store.withExecutor(other, async lease => { lease.requestRemoval(); });
  };
  second.resumeUnchangedApp(removed.store.read(other), removed.deps);
  await Promise.all(second.pendingRecoveryRetries());
  assert.equal(removed.attempts(), 1);
  assert.deepEqual(removed.issues, []);
});

test('an update that reached its apply phase, or was committed, is not resumed this way', async t => {
  for (const committed of [false, true]) {
    const w = world(t, () => {});
    const id = receipt(w.store, 'fixture', committed);
    const operations = w.operations();
    assert.equal(operations.resumeUnchangedApp(w.store.read(id), w.deps), false);
    assert.equal(operations.pendingRecoveryRetries().length, 0);
  }
});
