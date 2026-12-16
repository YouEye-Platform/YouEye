import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as autostartOrder from '../src/lib/apps/autostart-order';
import * as baseImage from '../src/lib/infrastructure/base-image';
import * as connectionNic from '../src/lib/incus/connection-nic';
import { withRealOperations } from './fixtures/update-provider-harness';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
function load(file: string, mocks: Record<string, any>, extra = '', log: Pick<Console, 'warn' | 'log' | 'error'> = console): any {
  const exports = {};
  const code = ts.transpileModule(readFileSync(path.join(root, file), 'utf8') + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports, console: log, encodeURIComponent, require: withRealOperations((id: string) => mocks[id] ?? {}) });
  return exports;
}

function fixture(mode = 'normal', spec?: any, options: { networkExit?: number; warnings?: string[] } = {}) {
  const name = spec?.containerName ?? 'app-example';
  const effects: string[] = [];
  let instance: any, watchdogStarts = 0, installed = false;
  const request = async (method: string, route: string, body?: any): Promise<any> => {
    if (method === 'GET') return { type: 'sync', metadata: instance };
    effects.push(`${method}:${route}`);
    if (method === 'POST') {
      instance = { ...body, status: 'Stopped' };
      // Exercise the real action-time watchdog check in the creation/start gap.
      await watchdog.startWatchdogContainer(name);
      if (mode === 'create-error') return { type: 'error', error: 'create rejected' };
    } else if (route.endsWith('/state')) {
      if (mode === 'start-error') return { type: 'error', error: 'start rejected' };
      if (!installed && instance.config['boot.autostart'] !== 'false') watchdogStarts++;
      instance.status = 'Running';
    } else if (body.config?.['boot.autostart'] === 'true') {
      assert.ok(installed, 'restart ownership published before installation completes');
      if (mode === 'enable-error') return { type: 'error', error: 'enable rejected' };
      instance.config['boot.autostart'] = 'true';
    }
    return { type: 'sync' };
  };
  const watchdog = load('src/lib/apps/app-reconciler.ts', {
    '../incus/server': { incusRequest: request },
    '../market/update-admission': { withContainerLifecycle: async (_: string, work: () => Promise<any>) => work() },
    '../maintenance/container-maintenance': { isContainerMaintenanceActive: () => false },
    '../market/metadata': { listInstalledApps: async () => [{ containers: [name] }] },
    '../market/storage': { inspectAppStorage: async () => ({ available: true }) },
  });
  const mocks = {
    '../incus/server': { incusRequest: request, execShell: async (_: string, script: string) => (
      script.includes(connectionNic.CONNECTION_NETWORKD_PATH)
        ? { stdout: 'written\n', stderr: '', exitCode: options.networkExit ?? 0 }
        : { stdout: 'ready', exitCode: 0 }) },
    '../incus/connection-nic': connectionNic,
    './oci-deployer': { containerExists: async () => false },
    '../apps/autostart-order': autostartOrder,
    'fixture-install': { install: async () => { if (mode === 'install-error') throw Error('install rejected'); installed = true; return 'a'.repeat(64); } },
  };
  const api = load('src/lib/infrastructure/lxd-deployer.ts', mocks,
    '\ninstallNodeAndApp = require("fixture-install").install;\nexports.deployLXDContainerInternal = deployLXDContainerInternal;',
    { ...console, warn: (...args: unknown[]) => { options.warnings?.push(args.join(' ')); } });
  const artifact = { containerName: name, tag: 'v1', version: '1.0.0', artifactSHA256: 'a'.repeat(64) };
  return { effects, get instance() { return instance; }, get watchdogStarts() { return watchdogStarts; },
    run: () => api.deployLXDContainerInternal(spec ?? { name: 'example', containerName: name, volumes: [
      { kind: 'custom', pool: 'data', source: 'retained', container: '/data' },
    ] },
    { eth0: { type: 'nic', network: 'app-bridge', name: 'eth0' } }, artifact, {}),
  };
}

test('application creation keeps its isolated NIC and persistent storage, and the watchdog out until installed', async () => {
  const f = fixture(); await f.run();
  assert.equal(f.watchdogStarts, 0);
  assert.equal(f.instance.devices.eth0.network, 'app-bridge');
  assert.equal(f.instance.devices.eth0['ipv4.address'], undefined);
  assert.equal(f.instance.devices.volume0.source, 'retained');
});
test('unknown network, rejected static/start/enable and failed installs cannot claim successful deployment', async () => {
  for (const mode of ['create-error', 'start-error', 'install-error', 'enable-error']) {
    const f = fixture(mode); await assert.rejects(f.run(), /rejected/);
    assert.equal(f.watchdogStarts, 0);
    assert.equal(f.instance.config['boot.autostart'], 'false');
  }
});

test('a just-started native app whose networkd is not active yet installs with no warning; other failures still warn', async () => {
  // The script writes the connection network file before it checks networkd, and networkd reads it when it starts.
  const quiet: string[] = [];
  await fixture('normal', undefined, { networkExit: connectionNic.NO_NETWORKD_EXIT, warnings: quiet }).run();
  assert.equal(quiet.length, 0, quiet.join('\n'));
  const loud: string[] = [];
  await fixture('normal', undefined, { networkExit: 5, warnings: loud }).run();
  assert.equal(loud.length, 1);
  assert.match(loud[0], /connection network file not set up \(exit 5\)/);
});

test('native apps are created from the local pinned base image', async () => {
  // A native app's runtime: the engine names the box's base alias, whatever its record says (`debian/12` before).
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const lxdSpec = engine.slice(engine.indexOf('const lxdSpec = {'), engine.indexOf('appDir:', engine.indexOf('const lxdSpec = {')));
  assert.match(lxdSpec, /image: NATIVE_BASE_IMAGE,/);
  assert.doesNotMatch(lxdSpec, /imageServer|images\.linuxcontainers\.org/);
  assert.match(engine, /import \{ SYSTEM_BASE_IMAGE_ALIAS as NATIVE_BASE_IMAGE \} from '\.\.\/infrastructure\/base-image';/);
  const native = { name: 'example', containerName: 'app-example', image: baseImage.SYSTEM_BASE_IMAGE_ALIAS,
    appDir: '/opt/app', port: 3000 };
  const f = fixture('normal', native); await f.run();
  // A local alias: no server or protocol, so Incus never reaches an image server.
  assert.deepEqual({ ...f.instance.source }, { type: 'image', alias: 'youeye-debian' });
});

test('static IP assignment rejects Incus error envelopes and waits for async completion before DNS publication', async () => {
  for (const failure of ['none', 'patch', 'operation', 'dns']) {
    const events: string[] = [];
    const api = load('src/lib/incus/static-ips.ts', {
      './ipv4': { isUsableIPv4: () => true },
      './server': { incusRequest: async (method: string, route: string) => {
        events.push(`${method}:${route}`);
        if (method === 'GET' && route === '/1.0/networks/incusbr0') return { type: 'sync', metadata: { config: { 'ipv4.address': '192.0.2.1/24' } } };
        if (route.includes('/operations/')) return { type: 'sync', metadata: { status: failure === 'operation' ? 'Failure' : 'Success', err: 'rejected operation' } };
        if (route.includes('/instances/')) return failure === 'patch' ? { type: 'error', error: 'rejected patch' } : { type: 'async', operation: '/1.0/operations/static' };
        return failure === 'dns' ? { type: 'error', error: 'rejected DNS' } : { type: 'sync' };
      } },
    });
    if (failure === 'none') {
      await api.applyStaticIP('youeye-pointer');
      const settled = events.findIndex(e => e.includes('/operations/'));
      assert.ok(settled >= 0 && settled < events.indexOf('PATCH:/1.0/networks/incusbr0'));
    } else {
      await assert.rejects(api.applyStaticIP('youeye-pointer'), /rejected/);
      if (failure !== 'dns') assert.ok(!events.includes('PATCH:/1.0/networks/incusbr0'));
    }
  }
});
