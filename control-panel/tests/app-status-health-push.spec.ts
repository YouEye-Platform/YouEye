/**
 * The drawer shows what the Control Panel told the UI. A power action pushed stopped, healthy or unhealthy; the health
 * check never did, so an app that crash-looped after it started stayed "running" in the drawer. The check now pushes
 * a change, and shares the record of what the UI accepted with the power actions.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

type Push = { appId: string; status: string };

function loadAppStatus(respond: (push: Push) => boolean, signals: { timeouts: number[]; timedOut?: boolean } = { timeouts: [] }) {
  const pushes: Push[] = [];
  const exports: Record<string, any> = {};
  const fetch = async (url: string, init: { body: string; signal?: AbortSignal }) => {
    if (init.signal?.aborted) throw new DOMException('The operation timed out.', 'TimeoutError');
    const push = { appId: decodeURIComponent(url.split('/apps/')[1].split('/')[0]), status: JSON.parse(init.body).status };
    pushes.push(push);
    const ok = respond(push);
    return { ok, status: ok ? 200 : 503, text: async () => '' };
  };
  const mocks: Record<string, unknown> = {
    fs: { readFileSync: () => 'bridge-token\n' },
    '@/lib/incus/container-ip': { getContainerIP: async () => '10.0.0.5' },
    '@/lib/log': { bodyExcerpt: (body: string) => body },
  };
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(process.cwd(), 'src/lib/ui/app-status.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, {
    exports, fetch, encodeURIComponent, JSON,
    AbortSignal: { timeout: (ms: number) => { signals.timeouts.push(ms); return signals.timedOut ? AbortSignal.abort() : new AbortController().signal; } },
    console: { warn() {}, error() {}, log() {} },
    require(name: string) {
      if (name in mocks) return mocks[name];
      throw Error(`Unexpected import: ${name}`);
    },
  });
  return { status: exports as {
    pushProbeStatusToUI(appId: string, state: string): Promise<boolean>;
    pushAppRuntimeStatusToUI(appId: string, status: string): Promise<boolean>;
    observeUIStart(start: string | null): void;
    UI_STATUS_PUSH_TIMEOUT_MS: number;
    uiStatusForProbe(state: string): string | null;
  }, pushes };
}

test('a health check maps running to healthy, unhealthy and crash-looping to unhealthy, and nothing else', () => {
  const { status } = loadAppStatus(() => true);
  assert.equal(status.uiStatusForProbe('running'), 'healthy');
  assert.equal(status.uiStatusForProbe('unhealthy'), 'unhealthy');
  assert.equal(status.uiStatusForProbe('crash-looping'), 'unhealthy');
  for (const state of ['starting', 'maintenance', 'unknown']) assert.equal(status.uiStatusForProbe(state), null);
});

test('an app that crash-loops after its start shows as not responding, and as running again once it recovers', async () => {
  const { status, pushes } = loadAppStatus(() => true);
  await status.pushAppRuntimeStatusToUI('notes', 'healthy'); // the start
  await status.pushProbeStatusToUI('notes', 'running');
  await status.pushProbeStatusToUI('notes', 'crash-looping');
  await status.pushProbeStatusToUI('notes', 'crash-looping');
  await status.pushProbeStatusToUI('notes', 'unhealthy');
  await status.pushProbeStatusToUI('notes', 'starting');
  await status.pushProbeStatusToUI('notes', 'running');
  assert.deepEqual(pushes, [
    { appId: 'notes', status: 'healthy' },
    { appId: 'notes', status: 'unhealthy' },
    { appId: 'notes', status: 'healthy' },
  ]);
});

test('a power action between two checks is not hidden by the record of the checks', async () => {
  const { status, pushes } = loadAppStatus(() => true);
  await status.pushProbeStatusToUI('notes', 'crash-looping');
  await status.pushAppRuntimeStatusToUI('notes', 'stopped'); // the person stops it
  await status.pushProbeStatusToUI('notes', 'unknown'); // stopped on purpose: the check changes nothing
  await status.pushAppRuntimeStatusToUI('notes', 'healthy'); // and starts it again
  await status.pushProbeStatusToUI('notes', 'crash-looping'); // still crash-looping: the drawer must hear it
  assert.deepEqual(pushes.map(push => push.status), ['unhealthy', 'stopped', 'healthy', 'unhealthy']);
});

test('the first check after a start sends every app once, and a push the UI refused is sent again', async () => {
  let accept = false;
  const { status, pushes } = loadAppStatus(() => accept);
  assert.equal(await status.pushProbeStatusToUI('notes', 'running'), false);
  accept = true;
  assert.equal(await status.pushProbeStatusToUI('notes', 'running'), true);
  assert.equal(await status.pushProbeStatusToUI('wiki', 'running'), true);
  assert.equal(await status.pushProbeStatusToUI('notes', 'running'), false);
  assert.deepEqual(pushes.map(push => `${push.appId}:${push.status}`), ['notes:healthy', 'notes:healthy', 'wiki:healthy']);
});

test('after the dashboard restarted, every status is sent once again; the same start sends only changes', async () => {
  const { status, pushes } = loadAppStatus(() => true);
  status.observeUIStart('2026-12-18T04:00:00Z');
  await status.pushProbeStatusToUI('notes', 'running');
  await status.pushProbeStatusToUI('wiki', 'crash-looping');
  status.observeUIStart('2026-12-18T04:00:00Z');
  status.observeUIStart(null); // a round that listed no instances says nothing
  await status.pushProbeStatusToUI('notes', 'running');
  await status.pushProbeStatusToUI('wiki', 'crash-looping');
  assert.equal(pushes.length, 2);
  status.observeUIStart('2026-12-18T05:30:00Z');
  await status.pushProbeStatusToUI('notes', 'running');
  await status.pushProbeStatusToUI('wiki', 'crash-looping');
  await status.pushProbeStatusToUI('notes', 'running');
  assert.deepEqual(pushes.map(push => `${push.appId}:${push.status}`),
    ['notes:healthy', 'wiki:unhealthy', 'notes:healthy', 'wiki:unhealthy']);
});

test('a push gives up after a few seconds instead of waiting for a dashboard that does not answer', async () => {
  const signals = { timeouts: [] as number[], timedOut: true };
  const { status } = loadAppStatus(() => true, signals);
  // The signal the push carries has run out: the push fails, and the next check sends it again.
  assert.equal(await status.pushProbeStatusToUI('notes', 'running'), false);
  assert.deepEqual(signals.timeouts, [status.UI_STATUS_PUSH_TIMEOUT_MS]);
  assert.ok(status.UI_STATUS_PUSH_TIMEOUT_MS <= 5000);
});

function loadHealthChecker(pushDelayMs: number) {
  const events: string[] = [];
  const loops: Array<() => void> = [];
  const exports: Record<string, any> = {};
  const mocks: Record<string, unknown> = {
    './app-prober': {
      APP_PROBER_DEFAULT_PERIOD_MS: 30000,
      getAppProbeResults: () => [],
      probeInstalledApps: async () => ['notes', 'wiki', 'cinema'].map(appId => ({ appId, state: 'crash-looping' })),
      resetHealthyBackoff: async () => { events.push('backoff'); },
      lastListedStart: (name: string) => (name === 'youeye-ui' ? '2026-12-18T04:00:00Z' : null),
    },
    './reconciler': { reconcileApps: async () => { events.push('reconcile'); } },
    '@/lib/health/jittered-timer': { startJitteredLoop: (run: () => void) => { loops.push(run); return () => {}; } },
    '@/lib/ui/app-status': {
      observeUIStart: (start: string | null) => { events.push(`ui start ${start}`); },
      pushProbeStatusToUI: async (appId: string) => {
        events.push(`push ${appId}`);
        await new Promise(resolve => setTimeout(resolve, pushDelayMs));
        events.push(`pushed ${appId}`);
        return true;
      },
    },
  };
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(process.cwd(), 'src/lib/market/health-checker.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, {
    exports, Promise, Map, Date,
    // The two seconds between the halves of a periodic check are told, not waited for.
    setTimeout: (run: () => void, ms: number) => {
      if (ms !== 2000) return setTimeout(run, ms);
      events.push('pause'); return setTimeout(run, 0);
    },
    console: { warn() {}, error() {}, log() {} },
    require(name: string) {
      if (name in mocks) return mocks[name];
      throw Error(`Unexpected import: ${name}`);
    },
  });
  return { checker: exports as { refreshHealthCheck(): Promise<void>; isHealthCheckInProgress(): boolean; startHealthChecker(): void }, events, loops };
}

test('a health check restarts apps first and tells the drawer afterwards, every app at once', async () => {
  const { checker, events } = loadHealthChecker(400);
  const started = Date.now();
  await checker.refreshHealthCheck();
  const took = Date.now() - started;
  // The restarts never wait for the dashboard.
  assert.deepEqual(events.slice(0, 3), ['backoff', 'reconcile', 'ui start 2026-12-18T04:00:00Z']);
  // All three pushes start before the first ends: a slow dashboard costs one push's time, not one per app.
  assert.deepEqual(events.slice(3, 6).sort(), ['push cinema', 'push notes', 'push wiki']);
  assert.equal(events.length, 9);
  assert.ok(took < 1000, `three 400 ms pushes took ${took} ms: they ran one after another`);
  assert.equal(checker.isHealthCheckInProgress(), false);
});

test('the periodic check leaves a moment between the health of the apps and their networks, an asked one does not', async () => {
  const { checker, events, loops } = loadHealthChecker(0);
  await checker.refreshHealthCheck();
  assert.deepEqual(events.slice(0, 2), ['backoff', 'reconcile']);
  events.length = 0;
  checker.startHealthChecker();
  loops[0]();
  while (checker.isHealthCheckInProgress()) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(events.slice(0, 3), ['backoff', 'pause', 'reconcile']);
});
