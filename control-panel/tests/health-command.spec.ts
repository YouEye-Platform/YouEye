// Command health checks (manifest `health.command`): waited for when a container starts, never polled at rest.
import assert from 'node:assert/strict';
import test from 'node:test';
import { COMMAND_PROBE_TIMEOUT_MS, waitForCommandHealth } from '../src/lib/market/health';
import { readinessCheck } from '../src/lib/apps/container-readiness';
import { appFixture, PIN } from './fixtures/app-format';
import type { InstallMetadata } from '../src/lib/market/types';

function clock() {
  let now = 0;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

test('a command that fails, then exits 0, is waited for and passes', async () => {
  const time = clock();
  const calls: Array<{ name: string; command: string[]; timeout: number }> = [];
  const codes = [1, 1, 0];
  const healthy = await waitForCommandHealth('app-demo-redis', ['valkey-cli', 'ping'], 60_000, undefined, {
    now: time.now, firstWait: 0, interval: 0,
    exec: async (name, command, options) => { calls.push({ name, command, ...options }); time.advance(2000); return { exitCode: codes.shift()! }; },
  });
  assert.equal(healthy, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], { name: 'app-demo-redis', command: ['valkey-cli', 'ping'], timeout: COMMAND_PROBE_TIMEOUT_MS });
});

test('a command that never exits 0 (or cannot run) times out', async () => {
  const time = clock();
  let tries = 0;
  const healthy = await waitForCommandHealth('app-demo-redis', ['valkey-cli', 'ping'], 10_000, undefined, {
    now: time.now, firstWait: 0, interval: 0,
    exec: async () => { tries += 1; time.advance(2000); if (tries % 2) throw new Error('exec failed'); return { exitCode: 127 }; },
  });
  assert.equal(healthy, false);
  assert.equal(tries, 5);
});

test('giving up ends the wait at once', async () => {
  let tries = 0;
  const healthy = await waitForCommandHealth('app-demo-redis', ['true'], 60_000, () => true, {
    firstWait: 0, interval: 0, exec: async () => { tries += 1; return { exitCode: 0 }; },
  });
  assert.equal(healthy, false);
  assert.equal(tries, 0);
});

test('readinessCheck gives a cache with a health command its command (update start, rollback, reconcile queue)', () => {
  const manifest = appFixture({ sidecars: [{ name: 'redis', image: `docker.io/valkey/valkey${PIN}`, health: { command: ['valkey-cli', 'ping'], timeout: 30 } }] });
  const metadata = { appId: 'demo', containers: [
    { name: 'redis', containerName: 'app-demo-redis', type: 'oci', role: 'cache' },
    { name: 'main', containerName: 'app-demo-main', type: 'oci', primary: true },
  ] } as unknown as InstallMetadata;
  assert.deepEqual(readinessCheck(metadata, manifest, 'app-demo-redis'), { type: 'command', command: ['valkey-cli', 'ping'], timeoutMs: 30_000 });
  assert.deepEqual(readinessCheck(metadata, manifest, 'app-demo-main'), { type: 'http', port: 8080, path: '/health', timeoutMs: 120_000 });
});
