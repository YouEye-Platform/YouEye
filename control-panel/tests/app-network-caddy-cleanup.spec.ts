import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as nodeAsyncHooks from 'node:async_hooks';
import test, { type TestContext } from 'node:test';
import { applyIncusDeviceMergePatch } from '../src/lib/incus/device-merge-patch';
import * as caddyNic from '../src/lib/incus/app-network-caddy-nic';
import { loadSource } from './fixtures/update-provider-harness';

/**
 * The network module over a fake Incus whose change of Caddy's devices takes `seconds` on a clock of its own; the
 * NIC is gone when it ended, or `goneAfter` seconds.
 */
function slowCaddy(t: TestContext, options: { seconds: number; goneAfter?: number; refuses?: boolean }) {
  let now = 1_000_000;
  let changed: number | null = null;
  let next: Record<string, unknown> | null = null;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const devices: Record<string, unknown> = { root: { type: 'disk' }, 'net-demo': { type: 'nic', network: 'yeapp1', name: 'eth-demo' } };
  const passed = () => (changed === null ? 0 : (now - changed) / 1000);
  const incusRequest = async (method: string, route: string, body?: { devices: Record<string, unknown> }) => {
    if (method === 'PUT' || method === 'PATCH') {
      if (options.refuses) return { type: 'error', error: 'device is busy', status_code: 400, error_code: 400 };
      changed = now; next = body!.devices;
      return { type: 'async', operation: '/1.0/operations/change' };
    }
    const wait = /change\/wait\?timeout=(\d+)/.exec(route);
    if (wait) {
      now += Math.max(0, Math.min(Number(wait[1]), options.seconds - passed())) * 1000;
      return { type: 'sync', metadata: passed() >= options.seconds ? { status: 'Success', status_code: 200 } : { status: 'Running', status_code: 103 } };
    }
    if (route.endsWith('/state')) return { type: 'sync', status_code: 200, metadata: { status: 'Stopped' } };
    const done = next !== null && passed() >= (options.goneAfter ?? options.seconds);
    return { type: 'sync', status_code: 200, metadata: { config: {}, devices: structuredClone(done ? next : devices) } };
  };
  const network = loadSource('lib/incus/app-network.ts', (name) => ({
    './server': { incusRequest, execShell: async () => ({ exitCode: 0 }) },
    './app-network-caddy-nic': caddyNic,
    './device-merge-patch': { applyIncusDeviceMergePatch },
    async_hooks: nodeAsyncHooks, 'node:async_hooks': nodeAsyncHooks,
  } as Record<string, unknown>)[name] ?? {}) as { removeCaddyFromAppNetwork: (appId: string) => Promise<void> };
  return { remove: () => network.removeCaddyFromAppNetwork('demo'), waited: () => passed() };
}

test('a NIC that leaves Caddy after 65 s is removed', async (t) => {
  const caddy = slowCaddy(t, { seconds: 65 });
  await caddy.remove();
  assert.equal(caddy.waited(), 65);
});

test('a detach that outlasts the wait is done when the NIC is gone, and a failure while it is there', async (t) => {
  const gone = slowCaddy(t, { seconds: 1000, goneAfter: 100 });
  await gone.remove();
  assert.equal(gone.waited(), 180);
  t.mock.restoreAll();
  const there = slowCaddy(t, { seconds: 1000 });
  await assert.rejects(there.remove(), /Remove Caddy NIC for demo did not finish within 180 s/);
});

test('a detach Incus refuses fails with its reason', async (t) => {
  await assert.rejects(slowCaddy(t, { seconds: 1, refuses: true }).remove(), /Remove Caddy NIC for demo failed: device is busy/);
});

test('only what takes devices away gets the longer wait', async () => {
  const source = await readFile(path.join(process.cwd(), 'src/lib/incus/app-network.ts'), 'utf8');
  assert.equal(source.match(/^\s+DETACH_WAIT_SECONDS,$/gm)?.length, 3);
  for (const what of ['Attach Caddy to', 'Attach proxy devices to', 'Attach system proxies for']) {
    assert.match(source, new RegExp(`waitForIncusOperation\\(patched, 60, \`${what} `));
  }
});


test('RFC 7396 device merge deletes only the explicit null entry', () => {
  const current = {
    root: { type: 'disk', path: '/', pool: 'default' },
    'net-session-app': { type: 'nic', network: 'yeapp1', name: 'eth-session' },
    'net-other-app': { type: 'nic', network: 'yeapp2', name: 'eth-other' },
  };

  const merged = applyIncusDeviceMergePatch(current, { 'net-session-app': null });

  assert.deepEqual(merged, {
    root: current.root,
    'net-other-app': current['net-other-app'],
  });
  assert.equal(current['net-session-app'].network, 'yeapp1');
  assert.notEqual(merged.root, current.root);
});

test('RFC 7396 device merge deletes multiple proxy entries without touching core devices', () => {
  const current = {
    eth0: { type: 'nic', network: 'incusbr0', name: 'eth0' },
    'app-session-ui': { type: 'proxy', listen: 'tcp:10.76.0.1:3000' },
    'app-session-id': { type: 'proxy', listen: 'tcp:10.76.0.1:3001' },
    'app-other-ui': { type: 'proxy', listen: 'tcp:10.76.0.33:3000' },
  };

  const merged = applyIncusDeviceMergePatch(current, {
    'app-session-ui': null,
    'app-session-id': null,
  });

  assert.deepEqual(merged, {
    eth0: current.eth0,
    'app-other-ui': current['app-other-ui'],
  });
});

test('Caddy cleanup applies an explicit null and sends only writable instance fields', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'src/lib/incus/app-network.ts'),
    'utf8',
  );
  const start = source.indexOf('export async function removeCaddyFromAppNetwork');
  const end = source.indexOf('// ─── Proxy Device Management', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const cleanup = source.slice(start, end);

  assert.match(
    cleanup,
    /const devicePatch: IncusDeviceMergePatch = \{ \[deviceName\]: null \}/,
  );
  assert.match(cleanup, /applyInstanceDeviceMergePatch\(\s*'youeye-caddy',\s*devicePatch,/);
});

test('system proxy cleanup null-deletes every matching device before Caddy cleanup', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'src/lib/incus/app-network.ts'),
    'utf8',
  );
  const start = source.indexOf('export async function removeSystemProxyDevices');
  const end = source.indexOf('// ─── Per-App Egress Isolation ACL', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const cleanup = source.slice(start, end);

  assert.match(cleanup, /const devicePatch: IncusDeviceMergePatch = \{\}/);
  assert.match(cleanup, /devicePatch\[name\] = null/);
  assert.match(cleanup, /applyInstanceDeviceMergePatch\(\s*instance,\s*devicePatch,/);
  assert.doesNotMatch(cleanup, /incusRequest\('PATCH'/);
});

test('writable instance update never echoes the complete read-only response', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'src/lib/incus/app-network.ts'),
    'utf8',
  );
  const start = source.indexOf('async function applyInstanceDeviceMergePatch');
  const end = source.indexOf('function assertIncusSuccess', start);
  const update = source.slice(start, end);

  assert.match(update, /devices: applyIncusDeviceMergePatch\(metadata\.devices, devicePatch\)/);
  assert.match(update, /incusRequest\('PUT', `\/1\.0\/instances\/\$\{instance\}`/);
  for (const field of ['architecture', 'config', 'description', 'ephemeral', 'profiles', 'stateful']) {
    assert.match(update, new RegExp(`${field}: metadata\\.${field}`));
  }
  assert.doesNotMatch(update, /\.\.\.metadata/);
  assert.match(update, /\{ ifMatch: read\.etag \}/);
});

test('uninstall API returns non-success while durable cleanup is incomplete', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'src/app/api/market/uninstall/route.ts'),
    'utf8',
  );

  assert.match(
    source,
    // (with code kept_during_removal when a keep request stopped it)
    /NextResponse\.json\(\{ \.\.\.result,[\s\S]*?\.\.\.cancelled \},\s*\{ status: result\.success \? 200 : 409 \}\)/,
  );
  assert.match(source, /if \(result\.success\) \{[\s\S]{0,160}?emitEvent\('app\.uninstalled'/);
});

test('network reconciliation does not turn a supported concurrent app mutation into a critical issue', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'src/lib/incus/app-network.ts'),
    'utf8',
  );
  const start = source.indexOf('export async function reconcileAppNetworks');
  const end = source.indexOf('// ─── Query Helpers', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const reconcile = source.slice(start, end);

  const conflictGuard = reconcile.indexOf('if (error instanceof AppNetworkOperationConflictError) return;');
  const staleLeaseGuard = reconcile.indexOf('if (!currentLease || leaseAdvanced)');
  const criticalObservation = reconcile.lastIndexOf('await observeIssue({');
  assert.notEqual(conflictGuard, -1);
  assert.notEqual(staleLeaseGuard, -1);
  assert.ok(conflictGuard < criticalObservation);
  assert.ok(staleLeaseGuard < criticalObservation);
  assert.match(reconcile, /currentLease\.operationId !== originalLease\.operationId/);
  assert.match(reconcile, /await resolveIssue\(`\$\{NETWORK_ISSUE_PREFIX\}\.\$\{originalLease\.appId\}`\)/);
  const lifecycle = reconcile.indexOf('await withAppLifecycle(originalLease.appId');
  const networkLock = reconcile.indexOf("withAppNetworkOperationLock(originalLease.appId, 'reconcile'");
  const attachmentRepair = reconcile.indexOf('addCaddyToProvedAppNetwork(lease.appId');
  assert.ok(lifecycle >= 0 && lifecycle < networkLock && networkLock < attachmentRepair);
  assert.match(reconcile, /error instanceof AppLifecycleAdmissionError/);
});

test('install preflight refusal cannot enter destructive rollback ownership', async () => {
  const source = await readFile(
    path.join(process.cwd(), 'src/lib/market/engine.ts'),
    'utf8',
  );
  const start = source.indexOf('export async function installApp');
  const end = source.indexOf('async function installAppLocked', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const install = source.slice(start, end);

  const resourcePreflight = install.indexOf('await preflightInstallResources');
  const pathPreflight = install.indexOf('preflightManifestStorage');
  const networkPreflight = install.indexOf('await preflightAppNetwork');
  const rollbackOwnedTry = install.indexOf("onEvent({ step: 0, totalSteps, status: 'running', message: 'Reserving isolated /27 app network...' });");
  assert.ok(resourcePreflight !== -1 && resourcePreflight < rollbackOwnedTry);
  assert.ok(pathPreflight !== -1 && pathPreflight < rollbackOwnedTry);
  assert.ok(networkPreflight !== -1 && networkPreflight < rollbackOwnedTry);
});
