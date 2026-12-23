import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as asyncHooks from 'node:async_hooks';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// The prober reads the instance record (never `/state`, which makes Incus measure disk usage) and asks a service
// only when the app has no HTTP check or the check fails: over TCP when its container declares a port, else by an
// exec whose "active" is kept 5 minutes for the same container start (a failure or a new start asks at once).

type Fixture = {
  status?: Record<string, string>;
  serviceActive?: boolean;
  httpOk?: boolean;
  httpStatus?: number;
  healthCheck?: unknown;
  /** Install metadata's own `healthCheck: false` (the only value that turns the HTTP check off). */
  appHealthcheck?: false;
  containers?: unknown[];
  /** Whether a declared port accepts a connection (default: as `serviceActive`). */
  tcp?: boolean;
  /** Each container's last start (`last_used_at`). */
  started?: Record<string, string>;
  clock?: { now: number };
  /** More installed apps beside notes (each with one container `app-<id>`), and the apps stopped on purpose. */
  apps?: string[];
  stoppedOnPurpose?: string[];
  /** What the round's address lookup answers, in turn (default: 10.0.0.2, not kept). */
  addresses?: Array<{ address: string | null; kept: boolean }>;
  /** Addresses whose HTTP check fails; how long each HTTP check takes on the clock. */
  downAt?: string[];
  checkMs?: number;
};

function prober(fixture: Fixture = {}) {
  const calls = { requests: [] as string[], execs: [] as string[], tcp: [] as string[], fetches: 0, cancelled: 0, statuses: [] as Array<{ state: string; level?: string }>, addresses: [] as string[], urls: [] as string[] };
  const clock = fixture.clock ?? { now: Date.parse('2026-12-13T12:00:00Z') };
  const status = fixture.status ?? { 'app-notes': 'Running' };
  const source = readFileSync(path.join(process.env.CONTROL_PANEL_ROOT || process.cwd(), 'src/lib/market/app-prober.ts'), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const api: any = {};
  const meta = {
    appId: 'notes', installedAt: '2026-01-01T00:00:00Z', enabled: true, desiredState: 'running',
    ...(fixture.appHealthcheck === false ? { healthCheck: false } : {}),
    containers: fixture.containers ?? [{
      name: 'main', containerName: 'app-notes', type: 'native', primary: true, port: 3000,
      ...(fixture.appHealthcheck === false ? {} : { healthCheck: fixture.healthCheck ?? { type: 'http', path: '/health', retries: 1 } }),
    }],
  };
  runInNewContext(code, {
    exports: api, console, AbortSignal, encodeURIComponent,
    Date: class extends Date { static now() { return clock.now; } },
    async fetch(url: string, init: RequestInit) {
      calls.fetches += 1;
      calls.urls.push(url);
      assert.equal(init.redirect, 'manual');
      clock.now += fixture.checkMs ?? 0;
      if (fixture.httpOk === false || fixture.downAt?.some(ip => url.includes(`//${ip}:`))) throw new Error('connection refused');
      const status = fixture.httpStatus ?? 200;
      return { ok: status >= 200 && status < 300, status, body: { cancel: async () => { calls.cancelled += 1; } } };
    },
    require(id: string) {
      if (id.endsWith('update-admission')) return { isAppHeld: () => false, isAppHeldByCaller: () => false, isAppUpdateReserved: () => false };
      if (id === 'node:async_hooks') return asyncHooks;
      if (id.endsWith('incus/container-ip')) return {
        forgetLeasesExcept() {},
        async runningInstanceAddress(record: { name: string }, options: { fresh?: boolean } = {}) {
          calls.addresses.push(`${record.name}${options.fresh ? ' fresh' : ''}`);
          return fixture.addresses?.shift() ?? { address: '10.0.0.2', kept: false };
        },
      };
      if (id.endsWith('app-reconciler')) return {
        shouldSuppressAppRecovery: (m: { appId: string }) => (fixture.stoppedOnPurpose ?? []).includes(m.appId),
        appReconciler: () => ({ request() {}, observeHealthy() {} }),
      };
      if (id.endsWith('installed-apps')) return {
        async getAllInstalledApps() { return ['notes', ...(fixture.apps ?? [])].map(appId => ({ appId })); },
        async updateHealthProbeState() {},
        async updateHealthStatus(_id: string, _status: string, detail: { appHealthState: string; failingLevel?: string }) {
          calls.statuses.push({ state: detail.appHealthState, level: detail.failingLevel });
        },
      };
      if (id.endsWith('metadata')) return {
        readInstallMetadata: async (appId: string) => appId === 'notes' ? structuredClone(meta) : {
          ...structuredClone(meta), appId,
          containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci', primary: true, port: 3000, healthCheck: { type: 'http', retries: 1 } }],
        },
      };
      if (id.endsWith('oci-deployer')) return {
        containerExists: async () => assert.fail('the prober reads the instance record itself'),
        getContainerIP: async () => '10.0.0.2',
      };
      if (id.endsWith('incus/server')) return {
        async incusRequest(method: string, route: string) {
          calls.requests.push(`${method} ${route}`);
          if (route === '/1.0/instances?recursion=1') {
            return { type: 'sync', status_code: 200, metadata: Object.entries(status).map(([name, value]) => ({
              name, status: value, last_used_at: fixture.started?.[name] ?? '2026-12-13T08:00:00Z',
            })) };
          }
          const name = decodeURIComponent(route.split('/')[3] ?? '');
          if (!(name in status)) return { type: 'error', error: 'Instance not found', metadata: null };
          return { type: 'sync', status_code: 200, metadata: { name, status: status[name], last_used_at: fixture.started?.[name] ?? '2026-12-13T08:00:00Z' } };
        },
        async execShell(container: string, command: string) {
          calls.execs.push(`${container}: ${command}`);
          return fixture.serviceActive === false ? { exitCode: 3, stdout: 'inactive\n' } : { exitCode: 0, stdout: 'active\n' };
        },
      };
      if (id.endsWith('health/issues')) return { async observeIssue() {}, async resolveIssue() {} };
      // Apps with no web page are checked by a TCP connect (app-ports spec); these apps have an HTTP check.
      if (id === './health') return {
        tcpAccepts: async (ip: string, port: number) => {
          calls.tcp.push(`${ip}:${port}`);
          return fixture.tcp ?? fixture.serviceActive !== false;
        },
      };
      if (id.endsWith('container-maintenance')) return { isContainerMaintenanceActive: () => false };
      if (id.endsWith('storage')) return { inspectAppStorage: async () => ({ available: true }) };
      if (id.endsWith('intended-restarts')) return { isIntendedRestart: () => false };
      throw new Error(`Unexpected dependency ${id}`);
    },
  });
  return {
    calls, clock, fixture,
    probe: () => api.probeInstalledApp('notes') as Promise<{ state: string; failingLevel?: string; detail: string }>,
    round: async () => JSON.parse(JSON.stringify(await api.probeInstalledApps())) as Awaited<Promise<Array<{ appId: string; state: string; failingLevel?: string; detail: string }>>>,
  };
}

test('a running container is read from its instance record, never from /state', async () => {
  const p = prober();
  const result = await p.probe();
  assert.equal(result.state, 'running');
  assert.deepEqual(p.calls.requests, ['GET /1.0/instances/app-notes']);
  assert.ok(p.calls.requests.every(request => !request.endsWith('/state')));
});

test('a healthy native app with an HTTP check makes no exec', async () => {
  const p = prober();
  assert.equal((await p.probe()).state, 'running');
  assert.equal(p.calls.fetches, 1);
  // The probe lets go of the response body (left unread, a later socket end threw in Node's HTTP client).
  assert.equal(p.calls.cancelled, 1);
  assert.deepEqual(p.calls.execs, []);
});

test('the periodic HTTP probe accepts an app sign-in redirect', async () => {
  const p = prober({ httpStatus: 302 });
  assert.equal((await p.probe()).state, 'running');
  assert.equal(p.calls.fetches, 1);
  assert.deepEqual(p.calls.tcp, []);
});

test('failing HTTP and a declared port that refuses report L2, asked over TCP, not by an exec', async () => {
  const p = prober({ httpOk: false, serviceActive: false });
  const result = await p.probe();
  assert.equal(result.failingLevel, 'L2');
  assert.match(result.detail, /app-notes\.service does not accept connections on port 3000/);
  assert.deepEqual(p.calls.tcp, ['10.0.0.2:3000']);
  assert.deepEqual(p.calls.execs, []);
});

test('failing HTTP and a port that accepts report L3', async () => {
  const p = prober({ httpOk: false, serviceActive: true });
  const result = await p.probe();
  assert.equal(result.failingLevel, 'L3');
  assert.match(result.detail, /connection refused/);
  assert.deepEqual(p.calls.execs, []);
  assert.equal(p.calls.tcp.length, 1);
});

test('an app without an HTTP check still asks its service (TCP on its port), and reports L2 when it is down', async () => {
  const healthy = prober({ appHealthcheck: false });
  assert.equal((await healthy.probe()).state, 'running');
  assert.equal(healthy.calls.fetches, 0);
  assert.deepEqual(healthy.calls.tcp, ['10.0.0.2:3000']);
  assert.deepEqual(healthy.calls.execs, []);

  const inactive = prober({ appHealthcheck: false, serviceActive: false });
  assert.equal((await inactive.probe()).failingLevel, 'L2');
});

/** A native app with no port and no HTTP check: its service can only be asked by an exec. */
const portless = [{ name: 'main', containerName: 'app-notes', type: 'native', primary: true, healthCheck: false }];

test('a service with no port is asked by exec once, then not again for 5 minutes while the container keeps its start', async () => {
  const p = prober({ appHealthcheck: false, containers: portless, started: { 'app-notes': '2026-12-13T08:00:00Z' } });
  assert.equal((await p.probe()).state, 'running');
  assert.deepEqual(p.calls.execs, ["app-notes: systemctl is-active 'app-notes.service'"]);
  for (let i = 0; i < 9; i++) {
    p.clock.now += 30_000;
    assert.equal((await p.probe()).state, 'running');
  }
  assert.equal(p.calls.execs.length, 1, 'a steady healthy app: no exec for 4.5 minutes');
  p.clock.now += 30_000;
  await p.probe();
  assert.equal(p.calls.execs.length, 2, 'asked again after 5 minutes');
  // The container started again (an Incus restart): asked at once.
  p.fixture.started!['app-notes'] = '2026-12-13T12:05:10Z';
  p.clock.now += 30_000;
  await p.probe();
  assert.equal(p.calls.execs.length, 3);
  assert.deepEqual(p.calls.tcp, [], 'no port: never TCP');
});

test('after a failure the service is asked at once, on every probe until it is active again', async () => {
  const p = prober({ appHealthcheck: false, containers: portless });
  await p.probe();
  assert.equal(p.calls.execs.length, 1);
  p.fixture.serviceActive = false;
  p.clock.now += 30_000;
  await p.probe();
  assert.equal(p.calls.execs.length, 1, 'still within the kept answer');
  p.clock.now += 5 * 60_000;
  assert.equal((await p.probe()).failingLevel, 'L2');
  p.clock.now += 30_000;
  await p.probe();
  p.clock.now += 30_000;
  p.fixture.serviceActive = true;
  assert.equal((await p.probe()).state, 'running');
  assert.equal(p.calls.execs.length, 4, 'each probe after the failure asked');
  p.clock.now += 30_000;
  await p.probe();
  assert.equal(p.calls.execs.length, 4, 'active again: kept again');
});

test('a dependency with a declared port is asked over TCP; one without is asked by exec and kept', async () => {
  const p = prober({
    containers: [
      { name: 'cache', containerName: 'app-notes-cache', type: 'native', port: 6379 },
      { name: 'worker', containerName: 'app-notes-worker', type: 'native' },
      { name: 'main', containerName: 'app-notes', type: 'native', primary: true, port: 3000, healthCheck: { type: 'http', retries: 1 } },
    ],
    status: { 'app-notes': 'Running', 'app-notes-cache': 'Running', 'app-notes-worker': 'Running' },
  });
  assert.equal((await p.probe()).state, 'running');
  p.clock.now += 30_000;
  assert.equal((await p.probe()).state, 'running');
  assert.deepEqual(p.calls.tcp, ['10.0.0.2:6379', '10.0.0.2:6379']);
  assert.deepEqual(p.calls.execs, ["app-notes-worker: systemctl is-active 'app-notes-worker.service'"]);
});

test('a stopped or missing container is L1 and asks nothing else', async () => {
  for (const status of [{ 'app-notes': 'Stopped' }, {}]) {
    const p = prober({ status });
    const result = await p.probe();
    assert.equal(result.failingLevel, 'L1');
    assert.deepEqual(p.calls.requests, ['GET /1.0/instances/app-notes']);
    assert.equal(p.calls.fetches, 0);
    assert.deepEqual(p.calls.execs, []);
  }
});

test('an inactive primary service still wins over a waiting dependency, as before', async () => {
  const p = prober({
    httpOk: false, serviceActive: false, status: { 'app-notes': 'Running' },
    containers: [
      { name: 'db', containerName: 'app-notes-db', type: 'oci' },
      { name: 'main', containerName: 'app-notes', type: 'native', primary: true, port: 3000, healthCheck: { type: 'http', retries: 1 } },
    ],
  });
  const result = await p.probe();
  assert.equal(result.failingLevel, 'L2');
  assert.match(result.detail, /app-notes\.service does not accept connections on port 3000/);
});

test('a health command is never run at rest: a running container with one is running, with no exec and no fetch', async () => {
  const p = prober({ containers: [{
    name: 'main', containerName: 'app-notes', type: 'oci', primary: true, port: 3000,
    healthCheck: { type: 'command', command: ['valkey-cli', 'ping'], retries: 3 },
  }] });
  assert.equal((await p.probe()).state, 'running');
  assert.equal(p.calls.fetches, 0);
  assert.deepEqual(p.calls.execs, []);
});

test('a failure of the app asks its dependencies again at once on the next probe', async () => {
  const p = prober({
    containers: [
      { name: 'worker', containerName: 'app-notes-worker', type: 'native' },
      { name: 'main', containerName: 'app-notes', type: 'native', primary: true, port: 3000, healthCheck: { type: 'http', retries: 3 } },
    ],
    status: { 'app-notes': 'Running', 'app-notes-worker': 'Running' },
  });
  assert.equal((await p.probe()).state, 'running');
  assert.equal(p.calls.execs.length, 1);
  p.fixture.httpOk = false;
  p.clock.now += 30_000;
  assert.equal((await p.probe()).failingLevel, 'L3');
  assert.equal(p.calls.execs.length, 1, 'the kept answer served this probe');
  p.clock.now += 30_000;
  await p.probe();
  assert.equal(p.calls.execs.length, 2, 'after the failure: asked at once');
});

// ─── A round: one instance list for every app, nothing for an app stopped on purpose ───

test('a round reads every instance in one list: no read per app, and none for apps stopped on purpose', async () => {
  const apps = Array.from({ length: 30 }, (_, i) => `app${i}`);
  const status: Record<string, string> = { 'app-notes': 'Running', 'app-app0': 'Running', 'app-app1': 'Running' };
  for (const appId of apps.slice(2)) status[`app-${appId}`] = 'Stopped';
  const p = prober({ apps, stoppedOnPurpose: apps.slice(2), status });
  const results = await p.round();
  assert.equal(results.length, 31);
  assert.deepEqual(results.filter(r => r.state === 'running').map(r => r.appId).sort(), ['app0', 'app1', 'notes']);
  assert.deepEqual(p.calls.requests, ['GET /1.0/instances?recursion=1'], 'one list call for 31 apps');
  assert.deepEqual(p.calls.addresses.sort(), ['app-app0', 'app-app1', 'app-notes']);
  assert.equal(p.calls.fetches, 3);
});

test('a round where every app is stopped on purpose asks Incus nothing', async () => {
  const p = prober({ apps: ['wiki'], stoppedOnPurpose: ['notes', 'wiki'] });
  const results = await p.round();
  assert.deepEqual(results.map(r => r.detail), ['Intentionally stopped by administrator', 'Intentionally stopped by administrator']);
  assert.deepEqual(p.calls.requests, []);
});

test('a container the list does not show running is read on its own before it counts as down', async () => {
  const p = prober({ status: { 'app-notes': 'Stopped' } });
  const [result] = await p.round();
  assert.equal(result.failingLevel, 'L1');
  assert.deepEqual(p.calls.requests, ['GET /1.0/instances?recursion=1', 'GET /1.0/instances/app-notes']);
  assert.equal(p.calls.fetches, 0);
});

test('a list older than a few seconds (a slow check in between) is read again', async () => {
  const p = prober({ apps: ['wiki', 'cinema'], status: { 'app-notes': 'Running', 'app-wiki': 'Running', 'app-cinema': 'Running' }, checkMs: 3_000 });
  await p.round();
  // notes at 0 s and wiki at 3 s use the first list; cinema's check begins at 6 s and reads it again.
  assert.deepEqual(p.calls.requests, ['GET /1.0/instances?recursion=1', 'GET /1.0/instances?recursion=1']);
  assert.equal(p.calls.fetches, 3);
});

test('a check that fails on a kept address reads the lease again and checks the new address once', async () => {
  const p = prober({
    addresses: [{ address: '10.0.0.2', kept: true }, { address: '10.0.0.9', kept: false }],
    downAt: ['10.0.0.2'],
  });
  const [result] = await p.round();
  assert.equal(result.state, 'running');
  assert.deepEqual(p.calls.addresses, ['app-notes', 'app-notes fresh']);
  assert.deepEqual(p.calls.urls, ['http://10.0.0.2:3000/health', 'http://10.0.0.9:3000/health']);
});

test('a check that fails on a freshly read address, or on a kept one that did not change, is not asked again', async () => {
  const fresh = prober({ addresses: [{ address: '10.0.0.2', kept: false }], downAt: ['10.0.0.2'] });
  assert.equal((await fresh.round())[0].failingLevel, 'L3');
  assert.ok(!fresh.calls.addresses.includes('app-notes fresh'));
  assert.equal(fresh.calls.urls.filter(url => url.endsWith('/health')).length, 1);

  const same = prober({
    addresses: [{ address: '10.0.0.2', kept: true }, { address: '10.0.0.2', kept: false }], downAt: ['10.0.0.2'],
  });
  assert.equal((await same.round())[0].failingLevel, 'L3');
  assert.deepEqual(same.calls.addresses.slice(0, 2), ['app-notes', 'app-notes fresh']);
  assert.equal(same.calls.urls.filter(url => url.endsWith('/health')).length, 1);
});
