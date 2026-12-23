// Every start and restart the Control Panel makes repairs the container's default route right after the start
// (`lib/incus/default-route-repair.ts`). Inside an app operation the route guard's own repair after the start event
// waits for the operation to end: a domain change restarts Home Assistant (on the home network) twice and its
// sign-in setup then waited on a wrong default route until it timed out. The repair lives in the shared start
// helpers, and this spec keeps every start path on them.
// Run: node --import tsx --test tests/start-route-repair.spec.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { containerOrder, fakeIncus, loadSnapshot, loadSource } from './fixtures/update-provider-harness';

const SRC = join(import.meta.dirname, '../src');

/**
 * The places that may send an Incus start or restart themselves, each with why. Everything else starts through one
 * of the helpers (the first four).
 */
const ALLOWED: Record<string, string> = {
  'lib/incus/snapshot.ts#startContainer': 'the shared start helper: repairs the route after its start',
  'lib/incus/snapshot.ts#restartContainer': 'the shared restart helper: repairs the route after its start',
  'lib/infrastructure/oci-deployer.ts#startOCIContainer': 'the OCI start helper: repairs the route after its start',
  'lib/apps/lifecycle.ts#changeContainerState': "the owner's start and restart: repairs the route after its start",
  'lib/incus/server.ts#updateInstanceState':
    'the generic state change; each of its calls that can start or restart is listed here on its own',
  'app/api/health/services/[slug]/restart/route.ts#POST':
    "a platform service from the health page (Pi-hole, Caddy, PostgreSQL, YouEye AI): no app operation holds it, so "
    + "the route guard's own repair after the start event runs at once",
  'lib/health/issues.ts#runIssueRepair':
    "a platform service restarted by a System Health repair (the same four): no app operation holds it",
  'lib/backup/postgres.ts#change':
    "an app's own stopped database, started for its backup dump under the app's hold and stopped after it: a "
    + 'database container gets no connection or home network NIC (only the primary container does: '
    + 'bridges/manager.ts resolveContainerName, the install\'s home network step), so it has no default route to repair',
  'lib/infrastructure/lxd-deployer.ts#deployLXDContainerInternal':
    'the first start of a container it just made: it has no connection NIC or home network NIC yet',
  'lib/infrastructure/lxd-deployer.ts#adoptRestoredLXDContainer':
    'the first start of a native app container a restore just made, before any connection NIC is added',
  'lib/backup/full-restore.ts#startContainerAfterRestore':
    "the platform's own services after a server restore: no app operation holds them",
  'lib/apps/pihole-api.ts#resyncPiholePassword': 'Pi-hole, a platform service: no app operation holds it',
  'app/api/apps/pihole/control/route.ts#containerAction': 'Pi-hole, a platform service: no app operation holds it',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.d\.ts$/.test(name) ? [path] : [];
  });
}

/** The function or method the text at `index` is in: the last declaration before it. */
function enclosing(source: string, index: number): string {
  const declaration = /(?:function\s+(\w+)\s*[(<])|(?:(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>)|(?:^ {2}(?:private\s+|public\s+|static\s+)*(?:async\s+)?(\w+)\s*\([^;\n]*\)\s*(?::[^;\n]*)?\{\s*$)/gm;
  let name = '(top level)';
  for (const match of source.slice(0, index).matchAll(declaration)) {
    const found = match[1] ?? match[2] ?? match[3];
    if (found && !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(found)) name = found;
  }
  return name;
}

/** The calls of `updateInstanceState` whose action can be a start or restart (not a literal stop, freeze or unfreeze). */
function stateHelperStarts(source: string): number[] {
  return [...source.matchAll(/(?<!function\s)\bupdateInstanceState\(\s*[^,()]+(?:\([^()]*\))?,\s*([^,)]+)/g)]
    .filter((match) => !['stop', 'freeze', 'unfreeze'].includes(match[1].trim().match(/^['"](\w+)['"]$/)?.[1] ?? ''))
    .map((match) => match.index!);
}

/** Every place that sends an Incus start or restart: a state PUT whose action is not a stop, or a literal start body. */
function startSites(): Map<string, string[]> {
  const sites = new Map<string, string[]>();
  const add = (file: string, source: string, index: number) => {
    const key = `${relative(SRC, file)}#${enclosing(source, index)}`;
    const line = source.slice(0, index).split('\n').length;
    sites.set(key, [...(sites.get(key) ?? []), `${relative(SRC, file)}:${line}`]);
  };
  for (const file of sourceFiles(SRC)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/['"]PUT['"],\s*[`'"][^`'"]*\/state[`'"]/g)) {
      const call = source.slice(match.index, match.index + 300);
      const action = call.match(/action:\s*['"](\w+)['"]/)?.[1];
      if (action && ['stop', 'freeze', 'unfreeze'].includes(action)) continue;
      add(file, source, match.index!);
    }
    // The generic state helper (`updateInstanceState`, lib/incus/server.ts): each call whose action can be a start.
    for (const index of stateHelperStarts(source)) add(file, source, index);
    // A start body built anywhere else (a raw request, a JSON payload); a type (`'start' | 'stop'`) is not one.
    for (const match of source.matchAll(/action:\s*['"](start|restart)['"](?!\s*\|)/g)) {
      const before = source.slice(Math.max(0, match.index! - 400), match.index);
      if (/['"]PUT['"],\s*[`'"][^`'"]*\/state[`'"][^;]*$/.test(before)) continue; // counted above
      add(file, source, match.index!);
    }
  }
  return sites;
}

test('every Incus start or restart goes through a helper that repairs the default route, or is allowed with a reason', () => {
  const sites = startSites();
  const unexpected = [...sites].filter(([key]) => !ALLOWED[key]).map(([key, lines]) => `${key} (${lines.join(', ')})`);
  assert.deepEqual(unexpected, [], 'start these through startContainer/restartContainer (lib/incus/snapshot.ts), '
    + 'startOCIContainer or restartContainerAndWait, or add them to ALLOWED with a reason');
  // An entry that no longer matches anything goes too, so the list stays the truth.
  const stale = Object.keys(ALLOWED).filter(key => !sites.has(key));
  assert.deepEqual(stale, [], 'these allowed places no longer start a container: remove them from ALLOWED');
});

test('the scan finds a start outside the helpers', () => {
  // A copy of the watchdog's old direct start: the scan must see it.
  const source = "async function startWatchdog(name) {\n  const started = await incusRequest('PUT', `/1.0/instances/${name}/state`, { action: 'start', timeout: 30 });\n}\n";
  const match = /['"]PUT['"],\s*[`'"][^`'"]*\/state[`'"]/.exec(source)!;
  assert.equal(enclosing(source, match.index), 'startWatchdog');
  assert.match(source.slice(match.index, match.index + 300), /action:\s*'start'/);
  // Through the generic state helper: a start, a computed action and an encoded name count; a stop and the helper's
  // own declaration do not.
  const helper = [
    'export async function updateInstanceState(\n  name: string,\n  action: Action,\n) {}',
    "await updateInstanceState(name, 'start');",
    "await updateInstanceState(encodeURIComponent(name), wasRunning ? 'restart' : 'start');",
    "await updateInstanceState(options.container, action, false);",
    "await updateInstanceState(name, 'stop');",
  ];
  assert.deepEqual(helper.map((line) => stateHelperStarts(line).length), [0, 1, 1, 1, 0]);
});

function snapshotWith(states: Record<string, 'Running' | 'Stopped'>) {
  const incus = fakeIncus();
  for (const [name, status] of Object.entries(states)) incus.addInstance(name, status);
  const repairs: string[] = [];
  const snapshot = loadSnapshot(incus, {
    routeRepair: async (name, reason) => {
      // The repair runs on the started container, after Incus started it.
      assert.equal(incus.instances.get(name)?.status, 'Running');
      repairs.push(`${name}:${reason}`);
      incus.log.push(`route:${name}`);
    },
  });
  return { incus, snapshot, repairs };
}

test('startContainer repairs the route once, after the start', async () => {
  const f = snapshotWith({ 'app-home-assistant': 'Stopped' });
  await f.snapshot.startContainer('app-home-assistant', { reason: 'app update start' });
  assert.deepEqual(f.incus.log, ['start:app-home-assistant', 'route:app-home-assistant']);
  assert.deepEqual(f.repairs, ['app-home-assistant:app update start']);
});

test('restartContainer repairs the route once, after its start', async () => {
  const f = snapshotWith({ 'app-home-assistant': 'Running' });
  await f.snapshot.restartContainer('app-home-assistant', { timeoutSec: 60, reason: 'sign-in setup' });
  assert.deepEqual(f.incus.log.filter(entry => !entry.startsWith('dhcp-stop:')),
    ['stop:app-home-assistant:60', 'start:app-home-assistant', 'route:app-home-assistant']);
  assert.deepEqual(f.repairs, ['app-home-assistant:sign-in setup']);
});

test('a start Incus refuses fails and repairs nothing', async () => {
  const f = snapshotWith({});
  await assert.rejects(f.snapshot.startContainer('app-missing'), /Container app-missing could not start/);
  assert.deepEqual(f.repairs, []);
});

test('a route repair that fails is logged and the start still succeeds', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const incus = fakeIncus();
  incus.addInstance('app-bazarr', 'Stopped');
  const snapshot = loadSnapshot(incus, { routeRepair: async () => { throw new Error('Incus answered nothing'); } });
  await snapshot.startContainer('app-bazarr', { reason: 'app rollback start' });
  assert.equal(incus.instances.get('app-bazarr')?.status, 'Running');
  assert.equal(warn.mock.calls.length, 1);
  assert.match(String(warn.mock.calls[0].arguments[0]),
    /\[default-route\] default route check of app-bazarr failed \(app rollback start\): Incus answered nothing/);
});

function ociDeployer(f: ReturnType<typeof snapshotWith>) {
  return loadSource('lib/infrastructure/oci-deployer.ts', (name: string) => {
    if (name === '../incus/server') return { incusRequest: f.incus.incusRequest };
    if (name === '../incus/snapshot') return f.snapshot;
    if (name === '../incus/default-route-repair') return {
      repairDefaultRouteAfterStart: async (container: string, reason: string) => {
        f.repairs.push(`${container}:${reason}`);
        f.incus.log.push(`route:${container}`);
      },
    };
    return {};
  }, { setTimeout: (run: () => void) => setImmediate(run) });
}

test('startOCIContainer and restartContainerAndWait each repair the route once per started container', async () => {
  const f = snapshotWith({ 'app-frigate': 'Stopped', 'app-home-assistant': 'Running' });
  const oci = ociDeployer(f);
  await oci.startOCIContainer('app-frigate', 60, 'app install start');
  await oci.restartContainerAndWait('app-home-assistant', 120, { reason: 'app install joined the home network' });
  assert.deepEqual(f.repairs, ['app-frigate:app install start', 'app-home-assistant:app install joined the home network']);
  assert.deepEqual(f.incus.log.filter(entry => /^(start|route):/.test(entry)),
    ['start:app-frigate', 'route:app-frigate', 'start:app-home-assistant', 'route:app-home-assistant']);
});

test("the owner's start and restart repair the route of each container they start, once", async () => {
  const f = snapshotWith({ 'app-memos': 'Running', 'app-memos-db': 'Stopped' });
  const meta = {
    appId: 'memos',
    containers: [
      { name: 'db', containerName: 'app-memos-db', type: 'oci', role: 'database' },
      { name: 'main', containerName: 'app-memos', type: 'oci', primary: true },
    ],
  };
  const stubs: Record<string, unknown> = {
    '@/lib/incus/server': { incusRequest: f.incus.incusRequest },
    '@/lib/incus/snapshot': f.snapshot,
    '@/lib/incus/default-route-repair': {
      repairDefaultRouteAfterStart: async (container: string, reason: string) => {
        assert.equal(f.incus.instances.get(container)?.status, 'Running');
        f.repairs.push(`${container}:${reason}`);
      },
    },
    '@/lib/market/metadata': { readInstallMetadata: async () => meta, saveInstallMetadata: async () => {} },
    './container-order': containerOrder(),
    '@/lib/pointer/managed-apps': {},
    '@/lib/ui/app-status': { pushAppRuntimeStatusToUI: async () => true },
    crypto: await import('node:crypto'),
    '@/lib/market/update-admission': { withAppLifecycle: async (_appId: string, work: () => unknown) => work() },
    './app-reconciler': { appReconciler: () => ({ resetCrashLoop() {} }) },
    '@/lib/market/propagation': { clearEnvRestartPending: async () => undefined },
    '@/lib/bridges/manager': { refreshConnectionGrants: async () => {}, requestRewire: () => {} },
  };
  const lifecycle = loadSource('lib/apps/lifecycle.ts', name => stubs[name] ?? {});
  await lifecycle.controlInstalledApp('memos', 'start', 'owner');
  // app-memos already ran: only the database started.
  assert.deepEqual(f.repairs, ['app-memos-db:app start']);
  f.repairs.length = 0;
  const restarted = await lifecycle.controlInstalledApp('memos', 'restart', 'owner');
  assert.deepEqual(f.repairs, ['app-memos-db:app restart', 'app-memos:app restart']);
  assert.equal(restarted.success, true);
  assert.equal('error' in restarted, false);
  // One that did not work says why: the page shows it.
  f.incus.instances.delete('app-memos-db');
  const failed = await lifecycle.controlInstalledApp('memos', 'start', 'owner');
  assert.equal(failed.success, false);
  assert.match(failed.error, /app-memos-db/);
});
