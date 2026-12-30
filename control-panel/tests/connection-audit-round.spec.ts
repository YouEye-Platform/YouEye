/**
 * The reconcile pass audits every installed app's connection list in the dashboard. The addresses that list shows (the
 * providers an app wants, its connections' peers) come from one instance list per pass (`AddressRound`), never from an
 * instance read per app and provider: an idle box with many installed apps, most of them stopped, asks Incus once.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { connectionPort } from '../src/lib/market/connection-port';
import { sameConnectionProjection } from '../src/lib/bridges/connection-projection';

const INSTANCE_ROUND_FRESH_MS = 5_000;

function fixture(options: { unlisted?: string[]; listFails?: boolean; disconnected?: string[]; bridges?: any[]; postMs?: number[] } = {}) {
  const requests: string[] = [];
  const singleReads: string[] = [];
  const posts: any[] = [];
  const status: Record<string, string> = {
    'app-broker': 'Running', 'app-relay': 'Stopped', 'app-c1': 'Stopped', 'app-c2': 'Stopped', 'app-c3': 'Running',
  };
  const ips: Record<string, string> = { 'youeye-ui': '10.10.0.2', 'app-broker': '10.22.0.5', 'app-c3': '10.30.0.5' };
  const mqtt = [{ type: 'mqtt', port: 1883, scope: 'user' }];
  const consumer = (id: string) => ({ appId: id, subdomain: id, domain: 'home.test', containers: [{ name: 'main', containerName: `app-${id}`, port: 3000 }] });
  const installed: Record<string, any> = {
    broker: { appId: 'broker', noWebAddress: true, containers: [{ name: 'main', containerName: 'app-broker' }], provides: mqtt },
    relay: { appId: 'relay', noWebAddress: true, containers: [{ name: 'main', containerName: 'app-relay' }], provides: mqtt },
    c1: consumer('c1'), c2: consumer('c2'), c3: consumer('c3'),
  };
  const wanting = { wants: [{ type: 'mqtt', name: 'Broker', scope: 'user' }], containers: [{ name: 'main', primary: true, port: 3000 }] };
  const frozen: Record<string, any> = {
    broker: { metadata: { name: 'Broker' }, containers: [{ name: 'main', primary: true, ports: [{ containerPort: 1883, protocol: 'tcp' }] }], provides: mqtt },
    relay: { metadata: { name: 'Relay' }, containers: [{ name: 'main', primary: true, ports: [{ containerPort: 1883, protocol: 'tcp' }] }], provides: mqtt },
    c1: wanting, c2: wanting, c3: wanting,
  };
  const mocks: Record<string, unknown> = {
    './store': { getBridgesForApp: async () => options.bridges ?? [], loadBridges: async () => [] },
    './suggestions': { disconnectedTargets: async () => new Set(options.disconnected ?? []) },
    './internet-store': { listInternetGrants: async () => [] },
    '../market/metadata': {
      readInstallMetadata: async (appId: string) => installed[appId] ?? null,
      listInstalledApps: async () => Object.values(installed),
    },
    '../market/frozen-manifest': {
      readInstalledAppManifest: async (appId: string) => {
        if (!frozen[appId]) throw new Error('no manifest in this fixture');
        return frozen[appId];
      },
    },
    '../market/connection-port': { connectionPort },
    './connection-projection': { sameConnectionProjection },
    '../incus/container-ip': {
      // The read of one container on its own (an instance read, and a lease read when it runs).
      getContainerIP: async (name: string) => { singleReads.push(name); return status[name] === 'Running' || name === 'youeye-ui' ? ips[name] ?? null : null; },
      runningInstanceAddress: async (record: { name: string; status: string }) => ({
        address: record.status === 'Running' ? ips[record.name] ?? null : null, kept: true,
      }),
    },
    '../incus/server': {
      incusRequest: async (method: string, route: string) => {
        requests.push(`${method} ${route}`);
        if (route !== '/1.0/instances?recursion=1') throw new Error(`unexpected ${route}`);
        if (options.listFails) return { type: 'error', error: 'unreachable', status_code: 500 };
        return { type: 'sync', metadata: Object.entries(status)
          .filter(([name]) => !options.unlisted?.includes(name))
          .map(([name, state]) => ({ name, status: state })) };
      },
    },
    'fs/promises': { readFile: async () => 'fixture-token' },
  };
  const compile = (file: string) => ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  // The connection environment's own module, on the same mocks (the manager takes an app's primary container from it).
  const environment: Record<string, any> = {};
  vm.runInNewContext(compile('src/lib/bridges/environment.ts'), { exports: environment, require: (name: string) => mocks[name] ?? {} });
  mocks['./environment'] = environment;
  const instanceRound: Record<string, any> = {};
  vm.runInNewContext(compile('src/lib/incus/instance-round.ts'), { exports: instanceRound, Date, Map, require: () => mocks['../incus/server'] });
  mocks['../incus/instance-round'] = instanceRound;
  const exports: Record<string, any> = {};
  vm.runInNewContext(compile('src/lib/bridges/manager.ts'), {
    exports, console, process: { env: {} }, Date, Map, Set, Promise,
    require: (name: string) => mocks[name] ?? {},
    AbortSignal, fetch: async (_url: string, request: any) => { await new Promise((resolve) => setTimeout(resolve, options.postMs?.shift() ?? 0)); posts.push(JSON.parse(request.body)); return { ok: true }; },
  });
  return { api: exports, requests, singleReads, posts, status };
}

const hosts = (post: any) => Object.fromEntries(post.available.map((entry: any) => [entry.appId, entry.host]));

test('one pass: one instance list for every audit, no read per app and provider; stopped providers listed by name', async () => {
  const f = fixture();
  const round = {};
  for (const appId of ['c1', 'c2', 'c3']) await f.api.pushConnectionsToUI(appId, { required: true, round });
  assert.deepEqual(f.requests, ['GET /1.0/instances?recursion=1']);
  assert.deepEqual(f.singleReads, ['youeye-ui'], 'only the dashboard\'s own address, once');
  assert.equal(f.posts.length, 3);
  for (const post of f.posts) assert.deepEqual(hosts(post), { broker: '10.22.0.5', relay: 'app-relay' });
});

test('the same projection as the reads one by one', async () => {
  const listed = fixture();
  const single = fixture();
  const round = {};
  for (const appId of ['c1', 'c2', 'c3']) {
    await listed.api.pushConnectionsToUI(appId, { required: true, round });
    await single.api.pushConnectionsToUI(appId, { required: true });
  }
  assert.deepEqual(listed.posts, single.posts);
  assert.equal(single.requests.length, 0);
  assert.equal(single.singleReads.length, 1 + 3 * 2, 'without a round: each provider read for each app');
});

test('a list older than INSTANCE_ROUND_FRESH_MS is read again', async () => {
  const f = fixture();
  const round: { at?: number } = {};
  await f.api.pushConnectionsToUI('c1', { required: true, round });
  round.at! -= INSTANCE_ROUND_FRESH_MS + 1;
  f.status['app-relay'] = 'Running';
  await f.api.pushConnectionsToUI('c2', { required: true, round });
  assert.equal(f.requests.length, 2);
  assert.equal(hosts(f.posts[1]).relay, 'app-relay', 'a provider just started, with no lease yet, is listed by name');
});

test('a container the list does not show, or no list at all, is read on its own', async () => {
  const unlisted = fixture({ unlisted: ['app-relay'] });
  await unlisted.api.pushConnectionsToUI('c1', { required: true, round: {} });
  assert.deepEqual(unlisted.singleReads, ['youeye-ui', 'app-relay']);
  const failing = fixture({ listFails: true });
  const round = {};
  await failing.api.pushConnectionsToUI('c1', { required: true, round });
  assert.deepEqual(failing.singleReads, ['youeye-ui', 'app-broker', 'app-relay']);
  assert.deepEqual(hosts(failing.posts[0]), { broker: '10.22.0.5', relay: 'app-relay' });
});

test('an audit with the round reads the list once and reports drift without writing', async () => {
  const f = fixture();
  const round = {};
  await assert.rejects(f.api.pushConnectionsToUI('c1', { required: true, auditOnly: true, round }), f.api.UIProjectionDriftError);
  await assert.rejects(f.api.pushConnectionsToUI('c2', { required: true, auditOnly: true, round }), f.api.UIProjectionDriftError);
  assert.equal(f.posts.length, 0);
  assert.equal(f.requests.length, 1);
});

// Disconnected by an admin, an app went on using the other one: the dashboard's proxy also serves what the app may ask
// for (`available`), with the person's own permission alone.
test('a target an admin disconnected is listed as closed; one never connected, and one connected again, are not', async () => {
  const state = (post: any) => Object.fromEntries(post.available.map((entry: any) => [entry.appId, entry.active]));
  const f = fixture({ disconnected: ['broker'] });
  await f.api.pushConnectionsToUI('c1', { required: true });
  assert.deepEqual(state(f.posts[0]), { broker: false, relay: undefined });
  const bridge = { id: 'c1-to-broker', from: 'c1', to: 'broker', direction: 'one-way', active: true };
  const again = fixture({ disconnected: ['broker'], bridges: [bridge] });
  await again.api.pushConnectionsToUI('c1', { required: true });
  assert.deepEqual(state(again.posts[0]), { broker: undefined, relay: undefined });
  // A new approval that did not get through leaves it closed.
  const failed = fixture({ disconnected: ['broker'], bridges: [{ ...bridge, active: false }] });
  await failed.api.pushConnectionsToUI('c1', { required: true });
  assert.equal(state(failed.posts[0]).broker, false);
});

test('of two updates of one app\'s connections the later one lands last, however slow the first', async () => {
  const options = { disconnected: [] as string[], postMs: [40, 0] };
  const f = fixture(options);
  const first = f.api.pushConnectionsToUI('c1');
  await new Promise((resolve) => setTimeout(resolve, 10));
  options.disconnected = ['broker'];
  await Promise.all([first, f.api.pushConnectionsToUI('c1')]);
  assert.deepEqual(f.posts.map((post) => post.available[0].active), [undefined, false]);
});
