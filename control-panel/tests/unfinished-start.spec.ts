// The minutes after a box starts: Incus holds every request that changes a container until it has started the box's
// apps, which took 43 to 56 s with 20 apps. A start asked for then (by the owner, or by the household folders pass) gave
// up after 30 s and left the app's start unfinished on record while the app ran, and every System update was refused.
// Run: CONTROL_PANEL_ROOT=$PWD node --import tsx --test tests/unfinished-start.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import * as aiSwitch from '../src/lib/market/ai-switch';
import { containerOrder, loadSource, realOperations } from './fixtures/update-provider-harness';

/** Incus on a box that is still starting: a change waits `startingMs`, then works; a caller that waits less gets a time-out. */
function box(meta: any, options: { startingMs?: number; states?: Record<string, string>; busy?: boolean; identity?: () => void; stopFails?: boolean; aiDown?: () => boolean } = {}) {
  const states: Record<string, string> = options.states ?? {};
  const saved: any[] = [];
  const calls: string[] = [];
  const pointer: [string, boolean][] = [];
  const admitted: [string, string, boolean][] = [];
  const incusRequest = async (method: string, url: string, body?: any, request: { timeout?: number } = {}) => {
    const name = decodeURIComponent(url.split('/')[3]);
    if (method === 'GET') return { type: 'sync', metadata: { status: states[name] ?? 'Running', config: {} } };
    calls.push(`${method} ${name} ${body.action ?? `autostart ${body.config['boot.autostart']}`}`);
    if ((request.timeout ?? 30_000) < (options.startingMs ?? 0)) throw new Error('Socket error: Socket timeout');
    if (body.action === 'start') states[name] = 'Running';
    return { type: 'sync', metadata: {} };
  };
  const server = { incusRequest };
  let record = structuredClone(meta);
  const held: string[] = [];
  const api = loadSource('lib/apps/lifecycle.ts', (name) => {
    if (name === '@/lib/market/ai-switch') return aiSwitch;
    if (name === '@/lib/incus/server' || name === '../incus/server') return server;
    if (name.endsWith('incus/operations')) return realOperations(server);
    if (name === '@/lib/market/metadata') return {
      readInstallMetadata: async (appId: string) => appId === record?.appId ? structuredClone(record) : null,
      listReadableInstalledApps: async () => [structuredClone(record)],
      saveInstallMetadata: async (next: any) => { record = structuredClone(next); saved.push(structuredClone(next)); },
    };
    if (name === './container-order') return containerOrder();
    if (name === '@/lib/market/update-admission') return { withAppLifecycle: async (appId: string, work: () => unknown) => {
      if (options.busy) throw new Error('App update executor lock is busy');
      held.push(appId); return work();
    } };
    if (name === './app-reconciler') return { appReconciler: () => ({ resetCrashLoop() { calls.push('fresh crash count'); } }) };
    if (name === '@/lib/pointer/managed-apps') return { setPointerManagedAppEnabled: async (id: string, on: boolean) => {
      if (options.aiDown?.()) throw new Error('YouEye AI is not answering');
      pointer.push([id, on]);
    } };
    if (name === '@/lib/ui/app-status') return { pushAppRuntimeStatusToUI: async () => true };
    if (name === '@/lib/incus/snapshot') return { stopContainerOrForce: async (name: string) => {
      calls.push(`stop ${name}`); if (options.stopFails) throw new Error('it does not stop'); states[name] = 'Stopped';
    }, stopTimeoutSec: () => 30 };
    if (name === '@/lib/market/household-folders') return { makeHouseholdPlaces: async () => undefined };
    if (name === '@/lib/bridges/manager') return { refreshConnectionGrants: async () => undefined, requestRewire() {} };
    if (name === '@/lib/pointer/app-providers') return { reconcileAppProvidersAfterLifecycle: async () => undefined, requestAppProviderReconcile() {} };
    if (name === '@/lib/market/propagation') return { clearEnvRestartPending: async () => undefined };
    if (name === '@/lib/incus/default-route-repair') return { repairDefaultRouteAfterStart: async () => undefined };
    if (name === '@/lib/admission/store') return { setAdmissionAppEnabled: async (appId: string, installationId: string, on: boolean) => {
      options.identity?.(); admitted.push([appId, installationId, on]);
    } };
    if (name === '@/lib/admission/projection') return { reconcileAdmissionProjections: async () => undefined };
    if (name === 'crypto') return { randomUUID: () => 'new-operation' };
    throw new Error(`unexpected require ${name}`);
  });
  return { api, calls, saved, pointer, admitted, held, record: () => record };
}

const containers = [{ name: 'main', containerName: 'app-navidrome', type: 'oci', primary: true }];
const app = (more: object = {}) => ({ appId: 'navidrome', name: 'Navidrome', databaseMode: 'none', containers, enabled: true, desiredState: 'running', ...more });
/** What the timed-out start left on the box. */
const unfinished = (more: object = {}) => ({ id: 'first', action: 'start', desiredState: 'running', state: 'partial', actor: 'household-folders',
  startedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:30.000Z', error: 'Socket error: Socket timeout',
  containers: [{ name: 'app-navidrome', bootAutostart: 'pending', runtime: 'pending' }], ...more });

test('a start asked for while Incus still starts the box\'s apps waits for it, and is finished on record', async () => {
  for (const actor of ['household-folders', 'cli']) {
    const f = box(app(), { startingMs: 56_000, states: { 'app-navidrome': 'Stopped' } });
    const result = await f.api.controlInstalledApp('navidrome', 'start', actor, { automatic: actor !== 'cli' });
    assert.equal(result.error, undefined);
    assert.equal(result.success, true);
    assert.equal(f.record().lifecycleOperation.state, 'completed');
  }
});

test('a start that did not finish on record is completed once the app runs, with all that follows a start', async () => {
  for (const [state, action] of [['partial', 'start'], ['applying', 'start'], ['partial', 'restart']]) {
    // YouEye AI was turned off for the app when its start failed.
    const f = box(app({ lifecycleOperation: unfinished({ state, action }), aiConnection: { externalInstallationId: 'ai-1', state: 'disabled' } }));
    assert.equal(await f.api.completeUnfinishedStart('navidrome'), true);
    const operation = f.record().lifecycleOperation;
    assert.equal(operation.state, 'completed');
    assert.equal(operation.error, undefined);
    assert.equal(operation.actor, 'household-folders', 'who asked stays');
    assert.deepEqual(operation.containers, [{ name: 'app-navidrome', bootAutostart: 'applied', runtime: 'applied' }]);
    assert.deepEqual(f.pointer, [['ai-1', true]]);
    assert.equal(f.record().aiConnection.state, 'active');
    assert.deepEqual(f.calls, ['PATCH app-navidrome autostart true'], 'the running app is not started or restarted again');
    assert.equal(f.held[0], 'navidrome', 'decided while the app is held');
  }
});

test('what follows a start fails (YouEye ID still starts): the start stays unfinished and is finished at the next look', async () => {
  let answering = false;
  const f = box(app({ installationId: 'install-1', lifecycleOperation: unfinished() }),
    { identity: () => { if (!answering) throw new Error('YouEye ID is not answering'); } });
  await assert.rejects(f.api.completeUnfinishedStart('navidrome'), /YouEye ID is not answering/);
  assert.equal(f.record().lifecycleOperation.state, 'partial');
  assert.equal(f.record().lifecycleOperation.error, 'YouEye ID is not answering');
  assert.deepEqual(f.admitted, []);
  answering = true;
  assert.equal(await f.api.completeUnfinishedStart('navidrome'), true);
  assert.equal(f.record().lifecycleOperation.state, 'completed');
  assert.equal(f.record().lifecycleOperation.error, undefined);
  assert.deepEqual(f.admitted, [['navidrome', 'install-1', true]], 'its web access is open again');
  assert.equal(await f.api.completeUnfinishedStart('navidrome'), false);
});

test('a record is left alone when it is finished, when the app does not run, and when its owner turned it off', async () => {
  const two = [...containers, { name: 'db', containerName: 'app-navidrome-db', type: 'oci', role: 'database' }];
  const cases: [string, any, any][] = [
    ['finished', app({ lifecycleOperation: unfinished({ state: 'completed' }) }), {}],
    ['no record', app(), {}],
    ['stopped', app({ lifecycleOperation: unfinished() }), { states: { 'app-navidrome': 'Stopped' } }],
    ['one of two runs', app({ containers: two, lifecycleOperation: unfinished() }), { states: { 'app-navidrome-db': 'Stopped' } }],
    ['turned off', app({ enabled: false, desiredState: 'stopped', lifecycleOperation: unfinished({ action: 'stop', desiredState: 'stopped' }) }), {}],
    ['turned off by an older record', app({ enabled: false, lifecycleOperation: unfinished() }), {}],
    ['being installed', app({ lifecycleState: 'installing', lifecycleOperation: unfinished() }), {}],
  ];
  for (const [what, meta, options] of cases) {
    const f = box(meta, options);
    assert.equal(await f.api.completeUnfinishedStart('navidrome'), false, what);
    assert.deepEqual(f.calls, [], what);
    assert.deepEqual(f.saved, [], what);
  }
  const removed = box(app());
  assert.equal(await removed.api.completeUnfinishedStart('gone'), false);
  // An operation that holds the app right now writes its own end.
  const busy = box(app({ lifecycleOperation: unfinished({ state: 'applying' }) }), { busy: true });
  await assert.rejects(busy.api.completeUnfinishedStart('navidrome'), /busy/);
  assert.deepEqual(busy.saved, []);
});

const unfinishedStop = (more: object = {}) => unfinished({ action: 'stop', desiredState: 'stopped', error: 'Socket error: Socket timeout', ...more });
const off = (more: object = {}) => app({ enabled: false, desiredState: 'stopped', lifecycleOperation: unfinishedStop(), ...more });

test('a stop that did not finish on record is the same stop again, for the same reason', async () => {
  const refusedPlace = { space: 'media', place: 'media/music', kind: 'music' };
  for (const [state, status] of [['partial', 'Stopped'], ['applying', 'Stopped'], ['partial', 'Running']]) {
    const f = box(off({ lifecycleOperation: unfinishedStop({ state }), refusedPlace }), { states: { 'app-navidrome': status } });
    assert.equal(await f.api.completeUnfinishedStop('navidrome'), true);
    const operation = f.record().lifecycleOperation;
    assert.equal(operation.state, 'completed');
    assert.equal(operation.error, undefined);
    assert.equal(operation.actor, 'household-folders', 'who asked stays');
    assert.equal(f.record().disabledBy, 'household-folders');
    assert.deepEqual(f.record().refusedPlace, refusedPlace, 'Settings still says why it is off');
    assert.deepEqual(f.calls, ['PATCH app-navidrome autostart false', 'stop app-navidrome']);
  }
  const stuck = box(off(), { stopFails: true });
  await assert.rejects(stuck.api.completeUnfinishedStop('navidrome'), (error: Error) => error.name === 'StopNotFinishedError' && /it does not stop/.test(error.message));
  assert.equal(stuck.record().lifecycleOperation.state, 'partial');
  for (const [what, meta] of [['turned on again', app({ lifecycleOperation: unfinished() })], ['finished', off({ lifecycleOperation: unfinishedStop({ state: 'completed' }) })],
    ['meant to run, whatever its last stop says', app({ lifecycleOperation: unfinishedStop() })]] as const) {
    const f = box(meta);
    assert.equal(await f.api.completeUnfinishedStop('navidrome'), false, what);
    assert.deepEqual([f.calls, f.saved], [[], []], what);
  }
});

test('an operation cut off by a restart of the Control Panel ends as interrupted, never one that goes on', async () => {
  for (const operation of [unfinished({ state: 'applying' }), unfinishedStop({ state: 'applying' })]) {
    const f = box(app({ lifecycleOperation: operation }), { states: { 'app-navidrome': 'Stopped' } });
    assert.equal(await f.api.endInterruptedOperation('navidrome'), true);
    assert.equal(f.record().lifecycleOperation.state, 'partial');
    assert.match(f.record().lifecycleOperation.error, /was interrupted before it finished/);
    assert.deepEqual(f.calls, [], 'no container is touched');
    assert.equal(await f.api.endInterruptedOperation('navidrome'), false);
  }
  const busy = box(app({ lifecycleOperation: unfinished({ state: 'applying' }) }), { busy: true });
  await assert.rejects(busy.api.endInterruptedOperation('navidrome'), /busy/);
  assert.deepEqual(busy.saved, []);
});

/** The watchdog's look, with what it asks of each app written down. */
function look() {
  const asked: string[] = [];
  const said: string[] = [];
  const fail: Record<string, Error> = {};
  const does = (what: string) => async (appId: string) => { asked.push(`${what} ${appId}`); if (fail[what]) throw fail[what]; return true; };
  const real = box(null).api;
  const { completeUnfinishedStarts } = loadSource('lib/apps/unfinished-starts.ts', (name) => {
    if (name === './lifecycle') return { completeUnfinishedStart: does('start'), completeUnfinishedStop: does('stop'), endInterruptedOperation: does('end'),
      startUnfinished: real.startUnfinished, stopUnfinished: real.stopUnfinished };
    if (name === './app-reconciler') return { isLockBusy: (error: Error) => /busy/.test(error.message) };
    throw new Error(`unexpected require ${name}`);
  }, { console: { log: (line: string) => said.push(line), warn: (line: string) => said.push(line) } });
  const once = async (meta: any, status: string) => { asked.length = 0; await completeUnfinishedStarts([meta], new Map([['app-navidrome', status]])); return [...asked]; };
  return { once, said, fail };
}

test('the watchdog settles a stop: at once when the app is off, three times at most while it runs', async () => {
  const f = look();
  assert.deepEqual(await f.once(off(), 'Stopped'), ['stop navidrome']);
  // A look that reached no container (a System update still holds the app, YouEye ID is away) is none of the three.
  for (const held of [Object.assign(new Error('a System update holds it'), { name: 'AppLifecycleAdmissionError' }), new Error('App update executor lock is busy'), new Error('YouEye ID did not answer')]) {
    f.fail.stop = held;
    for (let i = 0; i < 4; i++) assert.deepEqual(await f.once(off(), 'Running'), ['stop navidrome'], held.message);
  }
  f.fail.stop = Object.assign(new Error('it does not stop'), { name: 'StopNotFinishedError' });
  for (let i = 0; i < 3; i++) assert.deepEqual(await f.once(off(), 'Running'), ['stop navidrome']);
  assert.deepEqual(await f.once(off(), 'Running'), [], 'not for ever');
  assert.equal(f.said.filter(line => /could not be completed: it does not stop/.test(line)).length, 1);
  assert.deepEqual(await f.once(off(), 'Stopped'), ['stop navidrome'], 'it is off after all');
  // A later stop of the owner's that fails has its own three.
  await f.once(off({ lifecycleOperation: unfinishedStop({ state: 'completed' }) }), 'Stopped');
  assert.deepEqual(await f.once(off(), 'Running'), ['stop navidrome']);
});

test('the watchdog ends what is still "applying" with nobody working on it, and leaves what goes on alone', async () => {
  const f = look();
  const applying = app({ lifecycleOperation: unfinished({ state: 'applying' }) });
  assert.deepEqual(await f.once(applying, 'Stopped'), ['end navidrome'], 'it can not be completed: the app does not run');
  assert.deepEqual(await f.once(app({ lifecycleState: 'installing', lifecycleOperation: unfinished({ state: 'applying' }) }), 'Running'), ['end navidrome']);
  assert.deepEqual(await f.once(app({ lifecycleOperation: unfinished() }), 'Stopped'), [], 'one that ended with an error stays as it is');
  f.fail.start = new Error('YouEye AI did not answer');
  assert.deepEqual(await f.once(applying, 'Running'), ['start navidrome', 'end navidrome']);
  // Being started right now: the app is held, and its own end is written by the start.
  f.fail.start = f.fail.end = new Error('App update executor lock is busy');
  const before = f.said.length;
  assert.deepEqual(await f.once(applying, 'Running'), ['start navidrome']);
  assert.deepEqual(await f.once(applying, 'Stopped'), ['end navidrome']);
  assert.equal(f.said.length, before);
});

test('the watchdog completes them: every container of the app Running, each minute, one failure said once', async () => {
  const asked: string[] = [];
  const said: string[] = [];
  let fail: Error | null = null;
  const { completeUnfinishedStarts } = loadSource('lib/apps/unfinished-starts.ts', (name) => {
    if (name === './lifecycle') return { completeUnfinishedStart: async (appId: string) => { asked.push(appId); if (fail) throw fail; return true; }, completeUnfinishedStop: async () => { throw new Error('nothing was to be stopped'); },
      endInterruptedOperation: async () => { throw new Error('nothing was interrupted'); }, startUnfinished: box(null).api.startUnfinished, stopUnfinished: box(null).api.stopUnfinished };
    if (name === './app-reconciler') return { isLockBusy: (error: Error) => /busy/.test(error.message) };
    throw new Error(`unexpected require ${name}`);
  }, { console: { log: (line: string) => said.push(line), warn: (line: string) => said.push(line) } });
  const apps = [app({ lifecycleOperation: unfinished() }), { ...app(), appId: 'memos' },
    { ...app({ lifecycleOperation: unfinished() }), appId: 'off', enabled: false }];
  const running = new Map([['app-navidrome', 'Running']]);

  await completeUnfinishedStarts(apps, new Map([['app-navidrome', 'Stopped']]));
  await completeUnfinishedStarts(apps, new Map());
  assert.deepEqual(asked, [], 'not while it does not run');
  await completeUnfinishedStarts(apps, running);
  assert.deepEqual(asked, ['navidrome']);
  assert.equal(said.length, 1);

  fail = new Error('App update executor lock is busy');
  await completeUnfinishedStarts(apps, running);
  assert.equal(said.length, 1, 'a busy app is not a failure');
  fail = new Error('YouEye AI did not answer');
  await completeUnfinishedStarts(apps, running);
  await completeUnfinishedStarts(apps, running);
  assert.equal(asked.length, 4, 'tried again each time');
  assert.equal(said.length, 2, 'said once');

  const monitor = readFileSync(join(import.meta.dirname, '../src/lib/health/monitor.ts'), 'utf8');
  assert.match(monitor.slice(monitor.indexOf('async function checkContainerWatchdog')), /completeUnfinishedStarts\(/);
});

// The app's YouEye AI switch: a stop leaves it, a start or restart turns on only what an older YouEye turned off.
const withAI = (state: string, more: object = {}, turnedOff?: boolean) => app({
  aiConnection: { externalInstallationId: 'ai-1', state, ...(turnedOff === undefined ? {} : { turnedOff }) }, ...more });
const offByStop = { enabled: false, desiredState: 'stopped' };
const aiOf = (f: ReturnType<typeof box>) => { const { state, turnedOff } = f.record().aiConnection; return [state, turnedOff]; };

test('stop, then start or restart: the AI switch stays as a person left it, and YouEye AI is not asked', async () => {
  for (const [state, mark] of [['active', undefined], ['disabled', true]] as const) {
    const f = box(withAI(state, {}, mark), { states: { 'app-navidrome': 'Running' } });
    for (const action of ['stop', 'start', 'restart'] as const) {
      await f.api.controlInstalledApp('navidrome', action, 'owner');
      assert.deepEqual([f.pointer, aiOf(f)], [[], [state, mark]], action);
    }
  }
});

test('AI a start could not turn on is tried again, also while whoever connected it is away', async () => {
  const f = box(withAI('needs_attention', offByStop, false), { states: { 'app-navidrome': 'Stopped' } });
  await f.api.controlInstalledApp('navidrome', 'start', 'owner');
  assert.deepEqual([f.pointer, aiOf(f)], [[['ai-1', true]], ['needs_attention', undefined]]);
  // Away, with no key turned off by a stop: nothing to turn on.
  for (const mark of [undefined, true]) {
    const other = box(withAI('needs_attention', offByStop, mark), { states: { 'app-navidrome': 'Stopped' } });
    await other.api.controlInstalledApp('navidrome', 'start', 'owner');
    assert.deepEqual([other.pointer, aiOf(other)], [[], ['needs_attention', mark]]);
  }
});

test('stopped by an older YouEye, which turned its key off: on again after its start, or a forced restart', async () => {
  for (const [action, options] of [['start', {}], ['restart', { force: true }]] as const) {
    const f = box(withAI('disabled', offByStop), { states: { 'app-navidrome': 'Stopped' } });
    await f.api.controlInstalledApp('navidrome', action, 'owner', options);
    assert.deepEqual(f.pointer, [['ai-1', true]]);
    assert.deepEqual(aiOf(f), ['active', undefined]);
  }
});

test('switched off before the update while it ran: off through a stop, a start and a restart', async () => {
  for (const first of ['stop', 'restart'] as const) {
    const f = box(withAI('disabled'), { states: { 'app-navidrome': 'Running' } });
    await f.api.controlInstalledApp('navidrome', first, 'owner');
    assert.deepEqual(aiOf(f), ['disabled', true]);
    await f.api.controlInstalledApp('navidrome', 'stop', 'owner');
    await f.api.controlInstalledApp('navidrome', 'start', 'owner');
    assert.deepEqual([f.pointer, aiOf(f)], [[], ['disabled', true]]);
  }
});

test('an older start that failed turned its key off: that is no person\'s choice, and a start or restart turns it on', async () => {
  for (const state of ['partial', 'applying']) for (const actions of [['stop', 'start'], ['start'], ['restart', 'stop', 'start']] as const) {
    const f = box(withAI('disabled', { lifecycleOperation: unfinished({ state }) }), { states: { 'app-navidrome': 'Running' } });
    for (const action of actions) await f.api.controlInstalledApp('navidrome', action, 'owner');
    assert.deepEqual([f.pointer, aiOf(f)], [[['ai-1', true]], ['active', undefined]], actions.join());
  }
  // A person's choice stays, also there.
  const off = box(withAI('disabled', { lifecycleOperation: unfinished() }, true), { states: { 'app-navidrome': 'Running' } });
  await off.api.controlInstalledApp('navidrome', 'restart', 'owner');
  assert.deepEqual([off.pointer, aiOf(off)], [[], ['disabled', true]]);
});

test('a restart that fails leaves the key on: the app was not switched off, and one that does not run cannot use it', async () => {
  const f = box(withAI('disabled', { lifecycleOperation: unfinished() }), { states: { 'app-navidrome': 'Running' }, startingMs: 600_000 });
  await f.api.controlInstalledApp('navidrome', 'restart', 'owner');
  assert.equal(f.record().lifecycleOperation.state, 'partial');
  assert.deepEqual([f.pointer, aiOf(f)], [[['ai-1', true]], ['active', undefined]]);
});

test('YouEye AI down: a stop, a start and a restart all work, and the next start turns the key on', async () => {
  let down = true;
  const f = box(withAI('disabled', offByStop), { states: { 'app-navidrome': 'Stopped' }, aiDown: () => down });
  for (const action of ['start', 'restart', 'stop'] as const) {
    assert.equal((await f.api.controlInstalledApp('navidrome', action, 'owner')).success, true, action);
    assert.deepEqual(aiOf(f), ['disabled', false], 'not taken for a person\'s choice');
  }
  down = false;
  await f.api.controlInstalledApp('navidrome', 'start', 'owner');
  assert.deepEqual(aiOf(f), ['active', undefined]);
});
