/**
 * The app prober's round reads a running app container's address from the instance list it already has and the
 * bridge's lease, and keeps that lease for the container's start: no lease read per app every 30 s. A new start, a new
 * network or MAC address, or a `fresh` ask reads it again; a system container keeps its static address.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function load() {
  const clock = { now: Date.parse('2026-12-18T04:10:00Z') };
  const requests: string[] = [];
  const leases: Record<string, Array<{ address: string; hwaddr: string }>> = {
    yeapp3: [{ address: '10.88.0.5', hwaddr: '00:16:3e:aa:bb:01' }],
    yeapp4: [{ address: '10.88.1.5', hwaddr: '00:16:3e:aa:bb:01' }],
  };
  const exports: Record<string, any> = {};
  const mocks: Record<string, unknown> = {
    './server': {
      async incusRequest(method: string, route: string) {
        requests.push(`${method} ${route}`);
        const network = route.match(/^\/1\.0\/networks\/([^/]+)\/leases$/)?.[1];
        if (network) return { type: 'sync', status_code: 200, metadata: leases[network] ?? [] };
        return { type: 'error', error: 'unexpected', status_code: 500 };
      },
    },
    './static-ips': { getSystemStaticIP: async (name: string) => ({ 'youeye-ui': '10.0.3.15', 'youeye-odd': 'not-an-address' } as Record<string, string>)[name] ?? null },
    './ipv4': { isUsableIPv4: (value: string) => /^\d+\.\d+\.\d+\.\d+$/.test(value) },
    './readiness': { safeIncusFailure: (error: unknown) => String(error) },
  };
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(process.cwd(), 'src/lib/incus/container-ip.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, {
    exports, encodeURIComponent, Map, Set, Object, Error, Date: { now: () => clock.now },
    require(name: string) {
      if (name in mocks) return mocks[name];
      throw Error(`Unexpected import: ${name}`);
    },
  });
  return { ip: exports as {
    runningInstanceAddress(record: Record<string, unknown>, options?: { fresh?: boolean }): Promise<{ address: string | null; kept: boolean }>;
    forgetLeasesExcept(names: Set<string>): void;
    KEPT_LEASE_MS: number;
  }, requests, leases, clock };
}

const record = (overrides: Record<string, unknown> = {}) => ({
  name: 'app-notes', status: 'Running', last_used_at: '2026-12-18T04:00:00Z',
  config: { 'volatile.eth0.hwaddr': '00:16:3E:AA:BB:01' },
  expanded_devices: { eth0: { type: 'nic', network: 'yeapp3', name: 'eth0' } },
  ...overrides,
});
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test('a lease is read once per start, then kept', async () => {
  const { ip, requests } = load();
  assert.deepEqual(plain(await ip.runningInstanceAddress(record())), { address: '10.88.0.5', kept: false });
  for (let i = 0; i < 5; i++) assert.deepEqual(plain(await ip.runningInstanceAddress(record())), { address: '10.88.0.5', kept: true });
  assert.deepEqual(requests, ['GET /1.0/networks/yeapp3/leases']);
});

test('a new start, network or MAC address, or a fresh ask reads the lease again', async () => {
  const { ip, requests, leases } = load();
  await ip.runningInstanceAddress(record());
  await ip.runningInstanceAddress(record({ last_used_at: '2026-12-18T05:00:00Z' }));
  assert.equal(requests.length, 2, 'a new start');
  assert.deepEqual(plain(await ip.runningInstanceAddress(record({
    last_used_at: '2026-12-18T05:00:00Z', expanded_devices: { eth0: { type: 'nic', network: 'yeapp4', name: 'eth0' } },
  }))), { address: '10.88.1.5', kept: false });
  assert.equal(requests.length, 3, 'a new network');
  leases.yeapp4 = [{ address: '10.88.1.9', hwaddr: '00:16:3e:aa:bb:01' }];
  const changed = record({ last_used_at: '2026-12-18T05:00:00Z', expanded_devices: { eth0: { type: 'nic', network: 'yeapp4', name: 'eth0' } } });
  assert.deepEqual(plain(await ip.runningInstanceAddress(changed)), { address: '10.88.1.5', kept: true });
  assert.deepEqual(plain(await ip.runningInstanceAddress(changed, { fresh: true })), { address: '10.88.1.9', kept: false });
  assert.deepEqual(plain(await ip.runningInstanceAddress(changed)), { address: '10.88.1.9', kept: true });
});

test('no lease, a stopped container or a fixed address keep nothing; a system container uses its static address', async () => {
  const { ip, requests, leases } = load();
  leases.yeapp3 = [];
  assert.deepEqual(plain(await ip.runningInstanceAddress(record())), { address: null, kept: false });
  assert.deepEqual(plain(await ip.runningInstanceAddress(record())), { address: null, kept: false });
  assert.equal(requests.length, 2, 'no lease yet: asked every time');
  assert.deepEqual(plain(await ip.runningInstanceAddress(record({ status: 'Stopped' }))), { address: null, kept: false });
  assert.deepEqual(plain(await ip.runningInstanceAddress(record({
    expanded_devices: { eth0: { type: 'nic', network: 'yeapp3', name: 'eth0', 'ipv4.address': '10.88.0.7' } },
  }))), { address: '10.88.0.7', kept: false });
  assert.deepEqual(plain(await ip.runningInstanceAddress(record({ name: 'youeye-ui' }))), { address: '10.0.3.15', kept: false });
  assert.equal(requests.length, 2);
});

test('the leases of containers a round no longer lists are forgotten', async () => {
  const { ip, requests } = load();
  await ip.runningInstanceAddress(record());
  ip.forgetLeasesExcept(new Set(['app-wiki']));
  await ip.runningInstanceAddress(record());
  assert.equal(requests.length, 2);
});

test('a kept lease is read again after KEPT_LEASE_MS, and kept anew', async () => {
  const { ip, requests, leases, clock } = load();
  await ip.runningInstanceAddress(record());
  clock.now += ip.KEPT_LEASE_MS - 1;
  assert.deepEqual(plain(await ip.runningInstanceAddress(record())), { address: '10.88.0.5', kept: true });
  leases.yeapp3 = [{ address: '10.88.0.6', hwaddr: '00:16:3e:aa:bb:01' }];
  clock.now += 1;
  assert.deepEqual(plain(await ip.runningInstanceAddress(record())), { address: '10.88.0.6', kept: false });
  assert.deepEqual(plain(await ip.runningInstanceAddress(record())), { address: '10.88.0.6', kept: true });
  assert.equal(requests.length, 2);
});

test('an unusable static address falls back to the NIC, as getContainerIP does', async () => {
  const { ip } = load();
  assert.deepEqual(plain(await ip.runningInstanceAddress(record({ name: 'youeye-odd' }))), { address: '10.88.0.5', kept: false });
});
