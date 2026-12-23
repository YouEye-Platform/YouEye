/**
 * The installed-app admission reconcile (`reconcileInstalledAdmission`, every Control Panel start) writes Caddy only
 * when an app's gate differs. It compared the handlers as built with the ones Caddy returns (keys sorted, and since
 * 0.6.18 the forward-auth check carries the Control Panel retry), so they never matched and every start rewrote Caddy.
 *
 * It binds the apps one by one: an app that throws or that another operation holds stays pending alone, its failure
 * is logged with its id once, and a later pass tries only the apps still pending, without setting the others'
 * acknowledgements back again. The projection leaves those apps out until they are bound.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import { buildForwardAuthHandler, controlPanelDials } from '../src/lib/caddy/client';
import * as servers from '../src/lib/caddy/servers';
import { isAppUpdateExecutorLockBusy } from '../src/lib/market/update-executor-lock';

function loadModule(file: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(process.cwd(), 'src/lib', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, console, ...globals, require(name: string) {
    if (name in mocks) return mocks[name];
    // Objects built inside the vm context have its own Object prototype, which isDeepStrictEqual compares: the
    // read-back check compares them as plain JSON, as Caddy returns them.
    if (name === 'node:util') {
      return { isDeepStrictEqual: (a: unknown, b: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b))) };
    }
    return new Proxy({}, { get: (_target, property) => {
      if (property === '__esModule') return true;
      return () => { throw Error(`Unexpected effect: ${name}.${String(property)}`); };
    } });
  } });
  return exports;
}

const CONTROL_IP = '10.45.18.16';
const ID_DIAL = `${CONTROL_IP}:3001`;
const HEADERS = ['X-YouEye-Username', 'X-YouEye-Groups', 'X-YouEye-Email', 'X-YouEye-Name', 'X-YouEye-Uid'];
const meta = { appId: 'notes', subdomain: 'notes', domain: 'box.test', lifecycleState: 'active',
  containers: [{ containerName: 'app-notes' }] };

/** The app's route as Caddy returns it after a write: keys sorted, forward auth with or without the retry. */
function caddyConfig(withRetry: boolean) {
  const gate = buildForwardAuthHandler(ID_DIAL, '/forward-auth/caddy', HEADERS) as unknown as Record<string, unknown>;
  if (withRetry) gate.load_balancing = { try_duration: '10s', try_interval: '250ms' };
  const route = {
    '@id': 'app-notes', match: [{ host: ['notes.box.test'] }],
    handle: [
      { handler: 'headers', request: { delete: ['X-YouEye-App', 'X-YouEye-User', ...HEADERS] } },
      gate,
      { handler: 'reverse_proxy', upstreams: [{ dial: '10.45.18.40:3000' }] },
    ],
  };
  return JSON.parse(servers.canonicalJSON({ apps: { http: { servers: { srv0: { listen: [':443'], routes: [route] } } } } }));
}

function caddyClient(state: { config: Record<string, any>; writes: unknown[] }) {
  return {
    getConfig: async () => structuredClone(state.config),
    setConfig: async (value: Record<string, any>) => {
      // What the real setConfig does to every write.
      servers.applyControlPanelRetry(value, controlPanelDials(CONTROL_IP));
      state.writes.push(structuredClone(value));
      state.config = JSON.parse(servers.canonicalJSON(value));
    },
    buildForwardAuthHandler,
    currentControlPanelDials: async () => controlPanelDials(CONTROL_IP),
    resolveCaddyUpstreamDial: async () => ID_DIAL,
  };
}

async function reconcile(config: Record<string, any>) {
  const state = { config, writes: [] as unknown[] };
  const lifecycle = loadModule('admission/lifecycle.ts', {
    './store': { ensureAppAdmission: async () => ({}) },
    './start-pending': loadModule('admission/start-pending.ts', {}),
    '@/lib/identity/store': { ensureIdentitySchema: async () => {}, identityCommand: async () => {} },
    '@/lib/identity/internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './lookups': { resetProjectionAcknowledgements: async () => {} },
    '@/lib/market/metadata': { listInstalledApps: async () => [structuredClone(meta)] },
    '@/lib/caddy/client': caddyClient(state),
    '@/lib/caddy/servers': servers,
    '@/lib/identity/config': { getIdentityConfig: async () => ({ containerName: 'youeye-control', port: 3001 }) },
    '@/lib/incus/container-ip': { getContainerIP: async () => '10.45.18.40' },
    '@/lib/market/update-admission': { withAppLifecycle: async () => undefined, isAppHeld: () => false },
    '@/lib/market/update-executor-lock': { isAppUpdateExecutorLockBusy: () => false },
    '@/lib/caddy/scoped-grant-admission': { scopedGrantHandlers: () => null },
  });
  await lifecycle.reconcileInstalledAdmission();
  return { writes: state.writes, config: () => state.config };
}

test('a converged box: the app gate as Caddy keeps it is not rewritten at start', async () => {
  const { writes } = await reconcile(caddyConfig(true));
  assert.equal(writes.length, 0);
});

test('a box from before 0.6.18: one write gives the gate the retry, and the next start writes nothing', async () => {
  const first = await reconcile(caddyConfig(false));
  assert.equal(first.writes.length, 1);
  const gate = first.config().apps.http.servers.srv0.routes[0].handle[1];
  assert.deepEqual(gate.load_balancing, { try_duration: '10s', try_interval: '250ms' });
  const second = await reconcile(first.config());
  assert.equal(second.writes.length, 0);
});

// ─── App by app (a box with many apps after a System update) ───────────────────────────────────────────────────────

const APPS = ['mealie', 'notes', 'wiki'];
const busyLock = () => Object.assign(new Error('App update executor lock is busy'), { name: 'AppUpdateExecutorLockBusyError' });

/**
 * A box with three installed apps and a converged gateway. `fail` makes an app's bind throw at its policy step,
 * `held` marks an app another operation of this process holds, `busy` one whose lock another process holds.
 */
function startBox() {
  const box = {
    fail: new Map<string, string>(), held: new Set<string>(), busy: new Set<string>(), gatewayDown: false,
    commands: [] as string[], bindings: [] as string[], logs: [] as string[], errors: [] as string[],
  };
  const fakeConsole = {
    log: (...args: unknown[]) => box.logs.push(args.join(' ')),
    error: (...args: unknown[]) => box.errors.push(args.join(' ')),
    warn: (...args: unknown[]) => box.errors.push(args.join(' ')),
  };
  const startPending = loadModule('admission/start-pending.ts', {});
  const state = { config: { apps: { http: { servers: {} } } } as Record<string, any>, writes: [] as unknown[] };
  const caddy = caddyClient(state);
  const lifecycle = loadModule('admission/lifecycle.ts', {
    './store': {
      ensureAppAdmission: async (input: { appId: string; routes: Array<{ pathPrefix?: string }> }) => {
        // The bind's own call names the app's host alone; the pass's call after it brings the routes it found.
        const policyStep = input.routes.length === 1 && input.routes[0].pathPrefix === undefined;
        if (policyStep && box.fail.has(input.appId)) throw new Error(box.fail.get(input.appId));
        if (!policyStep) box.bindings.push(input.appId);
        return { installationId: `inst-${input.appId}`, ownerId: 'owner' };
      },
      reserveAppUserData: async () => {},
      saveResourceOwnership: async () => {},
      setGateBypass: async () => {},
    },
    './gate-bypass': { isGateBypassList: () => false },
    '@/lib/market/public-access': { youeyeSignInOn: () => false },
    './start-pending': startPending,
    './runtime-ownership': { bindRuntimeOwnership: async () => {} },
    '@/lib/identity/store': {
      ensureIdentitySchema: async () => {},
      identityCommand: async (statement: string) => { box.commands.push(statement); },
      identityRows: async () => [],
      identitySql: (value: unknown) => `'${String(value)}'`,
    },
    // YouEye ID's operations run here, as they do inside YouEye ID; the reset is the statement it runs.
    '@/lib/identity/internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './lookups': { resetProjectionAcknowledgements: async () => {
      box.commands.push('UPDATE admission_outbox SET acknowledged_revision = 0');
    } },
    '@/lib/market/metadata': {
      listInstalledApps: async () => APPS.map(appId => ({ appId, subdomain: appId, domain: 'box.test',
        lifecycleState: 'active', containers: [{ containerName: `app-${appId}` }] })),
      saveInstallMetadata: async () => {},
    },
    '@/lib/caddy/client': { ...caddy, getConfig: async () => {
      if (box.gatewayDown) throw new Error('connect ECONNREFUSED 10.45.18.2:2019');
      return caddy.getConfig();
    } },
    '@/lib/caddy/servers': servers,
    '@/lib/identity/config': { getIdentityConfig: async () => ({ containerName: 'youeye-control', port: 3001 }) },
    '@/lib/incus/container-ip': { getContainerIP: async () => null },
    '@/lib/market/update-admission': {
      withAppLifecycle: async (appId: string, work: () => Promise<unknown>) => {
        if (box.busy.has(appId)) throw busyLock();
        return work();
      },
      isAppHeld: (appId: string) => box.held.has(appId),
    },
    '@/lib/market/update-executor-lock': { isAppUpdateExecutorLockBusy },
    '@/lib/caddy/scoped-grant-admission': { scopedGrantHandlers: () => null },
  }, { console: fakeConsole });
  const resets = () => box.commands.filter(statement => /SET acknowledged_revision = 0/.test(statement)).length;
  return { box, lifecycle, startPending, resets };
}

test('one app throwing: the others are admitted, and the failure is logged with the app, the step and the error', async () => {
  const { box, lifecycle, startPending } = startBox();
  box.fail.set('notes', 'Shared database needs original owner resolution');
  const pass = await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual([...pass.admitted], ['mealie', 'wiki']);
  assert.deepEqual(JSON.parse(JSON.stringify(pass.failed)),
    [{ appId: 'notes', step: 'policy', error: 'Shared database needs original owner resolution' }]);
  assert.deepEqual(box.bindings, ['mealie', 'wiki']);
  assert.equal(box.errors.length, 1);
  assert.match(box.errors[0], /^\[admission\] notes: policy failed: Shared database needs original owner resolution/);
  // Only the failing app is held back from the projection.
  assert.equal(startPending.awaitsStartAdmission('notes'), true);
  assert.equal(startPending.awaitsStartAdmission('mealie'), false);
  assert.equal(startPending.awaitsStartAdmission('wiki'), false);
  assert.ok(box.logs.some(line => /2 installed apps admitted; failed: notes;/.test(line)));
});

test('a failure is logged once per app and error; a new error, and the recovery, are logged again', async () => {
  const { box, lifecycle } = startBox();
  box.fail.set('notes', 'Application ownership is quarantined');
  await lifecycle.reconcileInstalledAdmission();
  await lifecycle.reconcileInstalledAdmission();
  assert.equal(box.errors.length, 1);
  box.fail.set('notes', 'Installed route belongs to another app');
  await lifecycle.reconcileInstalledAdmission();
  assert.equal(box.errors.length, 2);
  assert.match(box.errors[1], /notes: policy failed: Installed route belongs to another app/);
  box.fail.clear();
  const pass = await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual([...pass.admitted], ['notes']);
  assert.ok(box.logs.includes('[admission] notes is admitted now'));
  assert.equal(box.logs.at(-1), '[admission] 1 installed app admitted; none is pending now');
});

test('a retry does not set the acknowledged apps back, and binds only the apps still pending', async () => {
  const { box, lifecycle, resets } = startBox();
  box.fail.set('wiki', 'Platform database command failed');
  await lifecycle.reconcileInstalledAdmission();
  assert.equal(resets(), 1);
  box.fail.clear();
  box.bindings.length = 0;
  const pass = await lifecycle.reconcileInstalledAdmission();
  assert.equal(resets(), 1, 'the acknowledgements are set back once per process');
  assert.deepEqual(box.bindings, ['wiki']);
  assert.deepEqual([...pass.admitted], ['wiki']);
  // Nothing left: a further pass binds nothing and reads nothing.
  box.bindings.length = 0;
  const idle = await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual([...idle.admitted], []);
  assert.deepEqual(box.bindings, []);
});

test('an app held by another operation is skipped, not failed; its update binds it when it ends', async () => {
  const { box, lifecycle, startPending, resets } = startBox();
  box.held.add('notes');
  const pass = await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual([...pass.waiting], ['notes']);
  assert.deepEqual([...pass.failed], []);
  assert.deepEqual(box.bindings, ['mealie', 'wiki']);
  assert.equal(box.errors.length, 0);
  assert.ok(box.logs.some(line => /waiting for another operation: notes;/.test(line)));
  assert.equal(startPending.awaitsStartAdmission('notes'), true);
  // The update ends and binds its app: the projection may acknowledge it at once, and the next pass has nothing to do.
  box.held.delete('notes');
  await lifecycle.bindInstalledAdmission({ appId: 'notes', subdomain: 'notes', domain: 'box.test', lifecycleState: 'active', containers: [] });
  assert.equal(startPending.awaitsStartAdmission('notes'), false);
  box.bindings.length = 0;
  await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual(box.bindings, []);
  assert.equal(resets(), 1, 'the held app is not set back again');
});

test('an app whose lock another process holds waits like a held one', async () => {
  const { box, lifecycle } = startBox();
  box.busy.add('wiki');
  const pass = await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual([...pass.waiting], ['wiki']);
  assert.deepEqual([...pass.failed], []);
  assert.equal(box.errors.length, 0);
  box.busy.clear();
  const next = await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual([...next.admitted], ['wiki']);
});

test('a gateway that does not answer fails the whole pass with its step; the next pass tries every app again', async () => {
  const { box, lifecycle, startPending, resets } = startBox();
  box.gatewayDown = true;
  await assert.rejects(lifecycle.reconcileInstalledAdmission(), (error: Error) =>
    error.name === 'AdmissionPassError' && /^gateway: connect ECONNREFUSED/.test(error.message));
  assert.deepEqual(box.bindings, []);
  for (const appId of APPS) assert.equal(startPending.awaitsStartAdmission(appId), true);
  box.gatewayDown = false;
  const pass = await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual([...pass.admitted], APPS);
  assert.equal(resets(), 1);
});

test('a pass that admits every app logs one line with the count', async () => {
  const { box, lifecycle } = startBox();
  await lifecycle.reconcileInstalledAdmission();
  assert.deepEqual(box.logs, ['[admission] 3 installed apps admitted']);
  assert.deepEqual(box.errors, []);
});

test('the projection leaves out the apps not bound yet, and drops cached "pending" answers when it acknowledges', async () => {
  const { box, lifecycle, startPending } = startBox();
  box.fail.set('wiki', 'Platform database command failed');
  await lifecycle.reconcileInstalledAdmission();
  const acknowledged = new Set<string>();
  let drops = 0;
  const challenge = '33333333-3333-4333-8333-333333333333';
  const projection = loadModule('admission/projection.ts', {
    'node:fs': { readFileSync: () => 'bridge-token' },
    './store': { getAdmissionSnapshots: async () => APPS.map(appId => ({
      policy: { appId, installationId: `inst-${appId}`, revision: 2 },
      reconciled: acknowledged.has(appId), principals: [] })) },
    'node:perf_hooks': { performance },
    '../../../../shared/admission-digest': { ADMISSION_RENEW_PATH: '/api/ui-bridge/admission/renew',
      admissionProjectionDigest: () => 'digest' },
    './logout': { reconcileAdmissionLogouts: async () => {} },
    './start-pending': startPending,
    '../identity/forward-auth-cache': { dropPendingForwardAuthDecisions: () => { drops++; } },
    '../../../../shared/admission': { isAdmissionPolicy: () => true, isUuid: () => true },
    '@/lib/identity/internal-api': { identityOperation: (_name: string, body: unknown) => body,
      IdentityOperationMissingError: class extends Error {} },
    '@/lib/identity/store': {
      ensureIdentitySchema: async () => {},
      identitySql: (value: unknown) => `'${String(value)}'`,
      identityRows: async (statement: string) => {
        // The leases of a round, one statement for every app it sends.
        if (/lease_sequence = o\.lease_sequence \+ 1/.test(statement)) {
          return [...statement.matchAll(/\('(inst-[a-z]+)'::uuid, '(\d+)'::bigint\)/g)].map(([, installation_id, revision]) => ({
            installation_id, revision: Number(revision), sequence: 1, issued: Date.now(), expires: Date.now() + 60_000 }));
        }
        return [];
      },
      // The acknowledgement: written (and "newly") only when the app is not acknowledged yet.
      identityStatementRows: async (ctes: string) => {
        const ack = /SET acknowledged_revision = '2'.*installation_id = 'inst-([a-z]+)'.*acknowledged_revision <> o\.revision/s.exec(ctes);
        if (!ack || acknowledged.has(ack[1])) return [];
        acknowledged.add(ack[1]);
        return [{ newly: true }];
      },
    },
  }, {
    process, AbortSignal,
    fetch: async (_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== 'POST') return { ok: true, json: async () => ({ challenge, schemaVersion: 1 }) };
      const payload = JSON.parse(init.body!);
      return { ok: true, json: async () => ({ challenge, installationId: payload.policy.installationId,
        revision: payload.policy.revision, sequence: payload.sequence, mappings: [] }) };
    },
  });
  await projection.reconcileAdmissionProjections();
  assert.deepEqual([...acknowledged].sort(), ['mealie', 'notes']);
  assert.equal(drops, 2);
  // Acknowledged already: the next round drops nothing.
  await projection.reconcileAdmissionProjections();
  assert.equal(drops, 2);
  // The failing app recovers in a later pass: the projection acknowledges it then.
  box.fail.clear();
  await lifecycle.reconcileInstalledAdmission();
  await projection.reconcileAdmissionProjections();
  assert.deepEqual([...acknowledged].sort(), APPS);
  assert.equal(drops, 3);
});
