import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as autostartOrder from '../src/lib/apps/autostart-order';
import { caddyManifest, piholeManifest, postgresManifest } from '../src/lib/infrastructure/manifests';
import {
  AUTORESTART_KEY, PLATFORM_AUTORESTART, autorestartConfig, reconcilePlatformAutorestart,
} from '../src/lib/incus/platform-autorestart';
import { buildImageRebuildRequest } from '../src/lib/incus/snapshot';
import { loadSource } from './fixtures/update-provider-harness';

test('Caddy, Pi-hole, PostgreSQL and Pointer ask Incus to restart them; Pi-hole still does not autostart', () => {
  const manifests = [caddyManifest('10.0.0.13'), piholeManifest('192.0.2.10', 'UTC'), postgresManifest('pw')];
  for (const manifest of manifests) assert.equal(manifest.autorestart, true, manifest.containerName);
  assert.equal(piholeManifest('192.0.2.10', 'UTC').autostart, false);
  // Pointer's manifest (pointer/runtime.ts pulls in the release code, so its source is read).
  const pointer = readFileSync('src/lib/pointer/runtime.ts', 'utf8');
  const manifest = pointer.slice(pointer.indexOf('export function pointerManifest('), pointer.indexOf('\n}\n', pointer.indexOf('export function pointerManifest(')));
  assert.match(manifest, /autostart: false,[\s\S]*autorestart: true,/);
  // Drive makes its container itself, with the key (drive/container.ts).
  assert.match(readFileSync('src/lib/drive/container.ts', 'utf8'), /\[AUTORESTART_KEY\]: 'true'/);
  assert.deepEqual([...PLATFORM_AUTORESTART].sort(), [...manifests.map(m => m.containerName), 'youeye-drive', 'youeye-pointer'].sort());
});

test('only a platform container may carry the key: an app asking for it is refused', () => {
  for (const name of PLATFORM_AUTORESTART) assert.deepEqual(autorestartConfig(name, true), { [AUTORESTART_KEY]: 'true' });
  assert.deepEqual(autorestartConfig('youeye-caddy', undefined), {});
  assert.deepEqual(autorestartConfig('app-memos', false), {});
  assert.throws(() => autorestartConfig('app-memos', true), /not a platform container/);
  assert.throws(() => autorestartConfig('youeye-ui', true), /not a platform container/);
});

function deployer() {
  const created: Array<{ name: string; config: Record<string, string> }> = [];
  const requests: string[] = [];
  const deployerModule = loadSource('lib/infrastructure/oci-deployer.ts', (name: string) => {
    if (name === '../incus/server') return {
      incusRequest: async (method: string, url: string, body?: any) => {
        requests.push(`${method} ${url}`);
        if (method === 'GET') return { type: 'error', error: 'Instance not found', error_code: 404 };
        if (method === 'POST' && url === '/1.0/instances') { created.push(body); return { type: 'sync' }; }
        throw new Error(`Unexpected Incus request ${method} ${url}`);
      },
    };
    if (name === '../incus/platform-autorestart') return { autorestartConfig };
    if (name === '../incus/snapshot' || name === '../incus/container-ip') return {};
    if (name === '../incus/static-ips') return { applyStaticIP: async () => {} };
    if (name === '../market/instance-ownership') return { ownershipConfig: () => ({ 'user.youeye.app_id': 'fixture' }) };
    if (name === '../apps/autostart-order') return autostartOrder;
    if (name === './image-fetch-retry') return { retryImageFetch: (fn: () => Promise<void>) => fn() };
    if (name === './oci-network-files') return { replaceSymlinkedNetworkFiles: async () => [] };
    if (name === '@/lib/incus/oci-image-volumes') return { diskMountPaths: () => [], imageVolumeDevicesFor: async () => ({}) };
    throw new Error(`Unexpected import ${name}`);
  });
  return { created, requests, deploy: deployerModule.deployOCIContainer as (...args: unknown[]) => Promise<void> };
}

test('the deployer creates the platform containers with the key, and apps without it', async () => {
  const platform = deployer();
  await platform.deploy(postgresManifest('pw', 'docker.io/library/postgres:18'), '', undefined, { start: false });
  await platform.deploy(caddyManifest('10.0.0.13'), '', undefined, { start: false });
  assert.deepEqual(platform.created.map(c => c.config[AUTORESTART_KEY]), ['true', 'true']);

  const app = deployer();
  await app.deploy({ name: 'memos', displayName: 'Memos', image: 'docker.io/example/memos:1', containerName: 'app-memos',
    ports: [], environment: {}, volumes: [] }, '', undefined, { owner: { kind: 'app' }, start: false });
  assert.equal(app.created[0].config[AUTORESTART_KEY], undefined);

  // A manifest that asks for it on an app is refused before Incus is asked anything.
  const refused = deployer();
  await assert.rejects(refused.deploy({ name: 'memos', displayName: 'Memos', image: 'docker.io/example/memos:1',
    containerName: 'app-memos', ports: [], environment: {}, volumes: [], autorestart: true }, '', undefined, { start: false }),
  /not a platform container/);
  assert.deepEqual(refused.requests, []);
});

test('a rebuild keeps the key: it sends no config, and Incus keeps the instance\'s own', () => {
  assert.deepEqual(Object.keys(buildImageRebuildRequest({ fingerprint: 'a'.repeat(64), reference: 'docker.io/library/caddy:2' })), ['source']);
});

function convergence(instances: Array<{ name: string; config?: Record<string, string> }>, failing: string[] = []) {
  const written: string[] = [];
  const lines: string[] = [];
  const io = {
    instances: async () => instances,
    setAutorestart: async (name: string) => { if (failing.includes(name)) throw new Error('Incus refused'); written.push(name); },
    log: (line: string) => { lines.push(line); },
  };
  return { written, lines, run: () => reconcilePlatformAutorestart(io) };
}

test('start-up sets a missing key, leaves a set one either way, skips a missing container and never touches apps', async () => {
  const box = convergence([
    { name: 'youeye-caddy', config: {} },
    { name: 'youeye-pihole', config: { 'boot.autostart': 'false' } },
    { name: 'youeye-postgres', config: { [AUTORESTART_KEY]: 'true' } },
    // No youeye-pointer yet (YouEye AI not installed).
    { name: 'app-memos', config: {} },
    { name: 'youeye-ui', config: {} },
  ]);
  assert.deepEqual(await box.run(), ['youeye-caddy', 'youeye-pihole']);
  assert.deepEqual(box.written, ['youeye-caddy', 'youeye-pihole']);
  assert.match(box.lines.join('\n'), /restarts youeye-caddy, youeye-pihole after a crash/);

  const chosen = convergence([{ name: 'youeye-caddy', config: { [AUTORESTART_KEY]: 'false' } }]);
  assert.deepEqual(await chosen.run(), []);

  // One that fails is logged; the others are still written, and nothing throws.
  const partly = convergence([{ name: 'youeye-caddy' }, { name: 'youeye-pointer', config: {} }], ['youeye-caddy']);
  assert.deepEqual(await partly.run(), ['youeye-pointer']);
  assert.match(partly.lines[0], /youeye-caddy: automatic restart could not be turned on: Incus refused/);
});

test('the start-up reconciliation runs the convergence and never fails on it', () => {
  const source = readFileSync('src/lib/incus/startup-reconciliation.ts', 'utf8');
  assert.match(source, /autorestart: async \(\) => \(await import\('\.\/platform-autorestart'\)\)\.reconcilePlatformAutorestart\(\)/);
  assert.match(source, /await dependencies\.autorestart\(\)\.catch\(/);
});

test('Incus\'s own restarts are noted from its events (no requestor), taken once by the watchdog, and forgotten', async () => {
  const { noteIncusRestart, takeIncusRestarts, retainIncusRestarts } = await import('../src/lib/incus/incus-restarts');
  noteIncusRestart('youeye-caddy', 1_000);
  noteIncusRestart('youeye-caddy', 2_000);
  noteIncusRestart('youeye-gone', 2_000);
  assert.deepEqual(takeIncusRestarts('youeye-caddy', 3_000), [1_000, 2_000]);
  assert.deepEqual(takeIncusRestarts('youeye-caddy', 3_000), []);
  // Older than 10 minutes: of no use to the crash-loop rule.
  noteIncusRestart('youeye-caddy', 0);
  assert.deepEqual(takeIncusRestarts('youeye-caddy', 11 * 60_000), []);
  retainIncusRestarts(new Set(['youeye-caddy']));
  assert.deepEqual(takeIncusRestarts('youeye-gone', 3_000), []);
  const watch = readFileSync('src/lib/incus/default-route-watch.ts', 'utf8');
  assert.match(watch, /if \(event\.action === 'instance-restarted' && !event\.requested\) noteIncusRestart\(name\);/);
});
