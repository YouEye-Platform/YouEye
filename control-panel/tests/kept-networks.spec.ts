/**
 * The kept network reads (lib/incus/kept-networks.ts): the list of names each time, each network read once, never
 * Incus's whole recursive list; what the Control Panel changes is read again at once.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { forgetKeptNetworks, KEPT_NETWORK_MS, readKeptNetworks, type KeptNetworksRequest } from '../src/lib/incus/kept-networks';
import { announceIncusChange, networkChangedBy, onIncusChange, type IncusChange } from '../src/lib/incus/network-changes';

type Network = { managed: boolean; type: string; config: Record<string, string> };

function fakeIncus(networks: Map<string, Network>) {
  const paths: string[] = [];
  const failing = new Set<string>();
  const request: KeptNetworksRequest = async <T>(path: string) => {
    paths.push(path);
    if (path === '/1.0/networks') {
      return { type: 'sync', metadata: [...networks.keys()].map((name) => `/1.0/networks/${encodeURIComponent(name)}`) as T };
    }
    const name = decodeURIComponent(path.slice('/1.0/networks/'.length));
    if (failing.has(name)) return { type: 'error', error: 'Failed to load network', error_code: 500 };
    const network = networks.get(name);
    if (!network) return { type: 'error', error: 'Network not found', error_code: 404 };
    return { type: 'sync', metadata: structuredClone(network) as T };
  };
  return { request, paths, failing };
}

const bridge = (address: string): Network => ({ managed: true, type: 'bridge', config: { 'ipv4.address': address, 'ipv6.address': 'none' } });

let clock = Date.parse('2026-12-19T08:00:00Z');
const now = () => clock;

beforeEach(() => { forgetKeptNetworks(); clock = Date.parse('2026-12-19T08:00:00Z'); });
afterEach(() => forgetKeptNetworks());

test('each network is read once and kept; later reads ask only for the names', async () => {
  const networks = new Map<string, Network>([
    ['incusbr0', bridge('10.20.30.1/24')],
    ['yeapp1', bridge('10.76.0.1/30')],
    ['ens18', { managed: false, type: 'physical', config: {} }],
  ]);
  const incus = fakeIncus(networks);
  const first = await readKeptNetworks(incus.request, { now });
  assert.equal(first.complete, true);
  assert.deepEqual(first.networks.map((network) => [network.name, network.managed, network.config['ipv4.address']]),
    [['incusbr0', true, '10.20.30.1/24'], ['yeapp1', true, '10.76.0.1/30'], ['ens18', false, undefined]]);
  assert.deepEqual(incus.paths.sort(), ['/1.0/networks', '/1.0/networks/ens18', '/1.0/networks/incusbr0', '/1.0/networks/yeapp1']);
  assert.ok(!incus.paths.some((path) => path.includes('recursion')), 'never the whole recursive list');

  incus.paths.length = 0;
  clock += 60_000;
  assert.deepEqual((await readKeptNetworks(incus.request, { now })).networks, first.networks);
  assert.deepEqual(incus.paths, ['/1.0/networks']);

  // A new app's bridge is read on its own; a removed one is gone.
  networks.set('yeapp2', bridge('10.76.0.5/30'));
  networks.delete('yeapp1');
  incus.paths.length = 0;
  const after = await readKeptNetworks(incus.request, { now });
  assert.deepEqual(after.networks.map((network) => network.name), ['incusbr0', 'ens18', 'yeapp2']);
  assert.deepEqual(incus.paths, ['/1.0/networks', '/1.0/networks/yeapp2']);
});

test('a network kept longer than its limit is read again: before the answer, or behind it', async () => {
  const networks = new Map<string, Network>([['incusbr0', bridge('10.20.30.1/24')]]);
  const incus = fakeIncus(networks);
  await readKeptNetworks(incus.request, { now });
  networks.set('incusbr0', bridge('10.20.31.1/24'));
  clock += KEPT_NETWORK_MS;
  incus.paths.length = 0;
  const behind = await readKeptNetworks(incus.request, { now, expired: 'background' });
  assert.equal(behind.networks[0].config['ipv4.address'], '10.20.30.1/24', 'answers as kept');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(incus.paths, ['/1.0/networks', '/1.0/networks/incusbr0'], 'and reads it again behind the answer');
  incus.paths.length = 0;
  assert.equal((await readKeptNetworks(incus.request, { now })).networks[0].config['ipv4.address'], '10.20.31.1/24');
  assert.deepEqual(incus.paths, ['/1.0/networks'], 'the read behind is kept');

  networks.set('incusbr0', bridge('10.20.32.1/24'));
  clock += KEPT_NETWORK_MS;
  incus.paths.length = 0;
  assert.equal((await readKeptNetworks(incus.request, { now })).networks[0].config['ipv4.address'], '10.20.32.1/24',
    'waits by default');
  assert.deepEqual(incus.paths, ['/1.0/networks', '/1.0/networks/incusbr0']);
});

test('a network that cannot be read is left out, not kept, and the answer says so; one gone since the list is no fault', async () => {
  const networks = new Map<string, Network>([['incusbr0', bridge('10.20.30.1/24')], ['yeapp1', bridge('10.76.0.1/30')]]);
  const incus = fakeIncus(networks);
  incus.failing.add('yeapp1');
  const read = await readKeptNetworks(incus.request, { now });
  assert.equal(read.complete, false);
  assert.deepEqual(read.networks.map((network) => network.name), ['incusbr0']);
  incus.failing.clear();
  incus.paths.length = 0;
  const again = await readKeptNetworks(incus.request, { now });
  assert.equal(again.complete, true);
  assert.deepEqual(incus.paths, ['/1.0/networks', '/1.0/networks/yeapp1']);

  forgetKeptNetworks();
  const gone: KeptNetworksRequest = async <T>(path: string) => path === '/1.0/networks'
    ? { type: 'sync', metadata: ['/1.0/networks/incusbr0', '/1.0/networks/veth1'] as T }
    : path.endsWith('veth1') ? { type: 'error', error: 'Network not found', error_code: 404 } : incus.request<T>(path);
  const read2 = await readKeptNetworks(gone, { now });
  assert.equal(read2.complete, true);
  assert.deepEqual(read2.networks.map((network) => network.name), ['incusbr0']);

  await assert.rejects(readKeptNetworks(async <T>() => ({ type: 'error', error: 'down', metadata: undefined as T }), { now }), /down/);
});

test('a change to a network forgets its kept read; a read started before a change keeps nothing', async () => {
  const networks = new Map<string, Network>([['incusbr0', bridge('10.20.30.1/24')], ['yeapp1', bridge('10.76.0.1/30')]]);
  const incus = fakeIncus(networks);
  await readKeptNetworks(incus.request, { now });
  networks.set('yeapp1', bridge('10.76.0.9/30'));
  announceIncusChange({ network: 'yeapp1' });
  incus.paths.length = 0;
  const read = await readKeptNetworks(incus.request, { now });
  assert.equal(read.networks[1].config['ipv4.address'], '10.76.0.9/30');
  assert.deepEqual(incus.paths, ['/1.0/networks', '/1.0/networks/yeapp1']);
  announceIncusChange({ instance: 'memos' });
  incus.paths.length = 0;
  await readKeptNetworks(incus.request, { now });
  assert.deepEqual(incus.paths, ['/1.0/networks'], 'an instance change is not a network change');

  // A slow read of the old network, then the change: what it read is not kept.
  forgetKeptNetworks();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const slow: KeptNetworksRequest = async <T>(path: string) => {
    const answer = await incus.request<T>(path);
    if (path !== '/1.0/networks') await held;
    return answer;
  };
  const pending = readKeptNetworks(slow, { now });
  await new Promise((resolve) => setImmediate(resolve));
  announceIncusChange({ network: null });
  release();
  await pending;
  incus.paths.length = 0;
  await readKeptNetworks(incus.request, { now });
  assert.deepEqual(incus.paths.sort(), ['/1.0/networks', '/1.0/networks/incusbr0', '/1.0/networks/yeapp1']);

  // A change to one network during a read: the others it read are kept (a burst of installs still fills the store).
  forgetKeptNetworks();
  let release2!: () => void;
  const held2 = new Promise<void>((resolve) => { release2 = resolve; });
  const slow2: KeptNetworksRequest = async <T>(path: string) => {
    const answer = await incus.request<T>(path);
    if (path !== '/1.0/networks') await held2;
    return answer;
  };
  const pending2 = readKeptNetworks(slow2, { now });
  await new Promise((resolve) => setImmediate(resolve));
  announceIncusChange({ network: 'yeapp1' });
  release2();
  await pending2;
  incus.paths.length = 0;
  await readKeptNetworks(incus.request, { now });
  assert.deepEqual(incus.paths, ['/1.0/networks', '/1.0/networks/yeapp1'], 'only the changed one is read again');

  // A slow list from before a network existed does not clear the guard of a newer change to it.
  forgetKeptNetworks();
  networks.set('yeapp2', bridge('10.76.0.5/30'));
  let releaseList!: () => void;
  const listHeld = new Promise<void>((resolve) => { releaseList = resolve; });
  const oldList: KeptNetworksRequest = async <T>(path: string) => {
    if (path === '/1.0/networks') {
      await listHeld;
      return { type: 'sync', metadata: ['/1.0/networks/incusbr0'] as T };
    }
    return incus.request<T>(path);
  };
  const before = readKeptNetworks(oldList, { now });
  let releaseRead!: () => void;
  const readHeld = new Promise<void>((resolve) => { releaseRead = resolve; });
  const holdYeapp2: KeptNetworksRequest = async <T>(path: string) => {
    const answer = await incus.request<T>(path);
    if (path.endsWith('/yeapp2')) await readHeld;
    return answer;
  };
  const newer = readKeptNetworks(holdYeapp2, { now });
  await new Promise((resolve) => setImmediate(resolve));
  networks.set('yeapp2', bridge('10.76.0.9/30'));
  announceIncusChange({ network: 'yeapp2' });
  releaseList();
  await before;
  releaseRead();
  await newer;
  incus.paths.length = 0;
  const read3 = await readKeptNetworks(incus.request, { now });
  assert.ok(incus.paths.includes('/1.0/networks/yeapp2'), 'the read from before the change was not kept');
  assert.equal(read3.networks.find((network) => network.name === 'yeapp2')!.config['ipv4.address'], '10.76.0.9/30');
});

test("a network's read under way is joined, not asked again; after a change to it, a new read is asked", async () => {
  const networks = new Map<string, Network>([['incusbr0', bridge('10.20.30.1/24')], ['yeapp1', bridge('10.76.0.1/30')]]);
  const incus = fakeIncus(networks);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const slow: KeptNetworksRequest = async <T>(path: string) => {
    const answer = await incus.request<T>(path);
    if (path.endsWith('/yeapp1')) await held;
    return answer;
  };
  const first = readKeptNetworks(slow, { now });
  await new Promise((resolve) => setImmediate(resolve));
  const second = readKeptNetworks(slow, { now });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(incus.paths.filter((path) => path === '/1.0/networks/yeapp1').length, 1, 'one read of it at a time');

  // A change to it while it is read: the read under way is from before it, so the next one asks again.
  networks.set('yeapp1', bridge('10.76.0.9/30'));
  announceIncusChange({ network: 'yeapp1' });
  const third = readKeptNetworks(slow, { now });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(incus.paths.filter((path) => path === '/1.0/networks/yeapp1').length, 2);
  release();
  const [a, b, c] = await Promise.all([first, second, third]);
  assert.equal(a.networks.length, 2);
  assert.equal(b.networks.length, 2);
  assert.equal(c.networks.find((network) => network.name === 'yeapp1')!.config['ipv4.address'], '10.76.0.9/30');
  incus.paths.length = 0;
  const kept = await readKeptNetworks(incus.request, { now });
  assert.deepEqual(incus.paths, ['/1.0/networks'], 'both kept');
  assert.equal(kept.networks.find((network) => network.name === 'yeapp1')!.config['ipv4.address'], '10.76.0.9/30');
});

test('four network reads at a time across every read of the store; one that never answers gives up its turn', async () => {
  const networks = new Map<string, Network>(Array.from({ length: 10 }, (_, i) => [`yeapp${i}`, bridge(`10.76.0.${4 * i + 1}/30`)]));
  const incus = fakeIncus(networks);
  let inFlight = 0;
  let most = 0;
  const releases: Array<() => void> = [];
  const slow: KeptNetworksRequest = async <T>(path: string) => {
    if (path === '/1.0/networks') return incus.request<T>(path);
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise<void>((resolve) => releases.push(resolve));
    inFlight -= 1;
    return incus.request<T>(path);
  };
  // Two loads at once (one that stopped waiting and the next): together never more than four reads.
  let settled = false;
  const both = Promise.all([readKeptNetworks(slow, { now }), readKeptNetworks(slow, { now })]).finally(() => { settled = true; });
  for (let round = 0; round < 50 && !settled; round++) {
    await new Promise((resolve) => setImmediate(resolve));
    releases.splice(0).forEach((release) => release());
  }
  const [a, b] = await both;
  assert.equal(most, 4);
  assert.equal(a.networks.length, 10);
  assert.equal(b.networks.length, 10);
  assert.equal(incus.paths.filter((path) => path !== '/1.0/networks').length, 10, 'each network read once');

  // A read that never answers is given up after twice the request timeout, so its turn goes on.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    forgetKeptNetworks();
    const never: KeptNetworksRequest = async <T>(path: string) => (path === '/1.0/networks'
      ? { type: 'sync', metadata: ['/1.0/networks/yeapp0'] as T }
      : new Promise<never>(() => undefined));
    const stuck = readKeptNetworks(never, { now });
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(10_000);
    const read = await stuck;
    assert.equal(read.complete, false);
  } finally {
    mock.timers.reset();
  }
  incus.paths.length = 0;
  const after = await readKeptNetworks(incus.request, { now });
  assert.equal(after.complete, true, 'the slots are free again');
});

test('a change to a network whose name is not known: every kept read is past its time, none is thrown away', async () => {
  const networks = new Map<string, Network>([['incusbr0', bridge('10.20.30.1/24')], ['yeapp1', bridge('10.76.0.1/30')]]);
  const incus = fakeIncus(networks);
  await readKeptNetworks(incus.request, { now });
  announceIncusChange({ network: null });
  incus.paths.length = 0;
  const behind = await readKeptNetworks(incus.request, { now, expired: 'background' });
  assert.equal(behind.networks.length, 2, 'answers as kept');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(incus.paths.sort(), ['/1.0/networks', '/1.0/networks/incusbr0', '/1.0/networks/yeapp1'], 'read again behind');
  announceIncusChange({ network: null });
  incus.paths.length = 0;
  await readKeptNetworks(incus.request, { now });
  assert.deepEqual(incus.paths.sort(), ['/1.0/networks', '/1.0/networks/incusbr0', '/1.0/networks/yeapp1'], 'before the answer by default');
});

test('which requests change a network', () => {
  assert.equal(networkChangedBy('POST', '/1.0/networks', { name: 'yeapp3', type: 'bridge' }), 'yeapp3');
  assert.equal(networkChangedBy('POST', '/1.0/networks', {}), null);
  assert.equal(networkChangedBy('DELETE', '/1.0/networks/yeapp3'), 'yeapp3');
  assert.equal(networkChangedBy('PATCH', '/1.0/networks/incusbr0?project=default'), 'incusbr0');
  assert.equal(networkChangedBy('PUT', '/1.0/networks/ye%61pp3'), 'yeapp3');
  assert.equal(networkChangedBy('POST', '/1.0/networks/yeapp3'), 'yeapp3', 'a rename');
  for (const [method, path] of [['GET', '/1.0/networks/yeapp3'], ['GET', '/1.0/networks?recursion=1'],
    ['PUT', '/1.0/network-acls/yeapp3'], ['POST', '/1.0/networks/yeapp3/forwards'], ['GET', '/1.0/networks/yeapp3/state']]) {
    assert.equal(networkChangedBy(method, path), undefined, `${method} ${path}`);
  }
});

test('incusRequest tells the listeners of a network or instance change once it has its answer, and nothing of a read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kept-networks-'));
  const socket = join(directory, 'incus.sock');
  const server = http.createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    response.setHeader('content-type', 'application/json');
    if (request.url === '/1.0/networks/missing') {
      response.statusCode = 404;
      response.end(JSON.stringify({ type: 'error', error: 'Network not found', error_code: 404 }));
      return;
    }
    response.end(JSON.stringify({ type: 'sync', status_code: 200, metadata: {} }));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const oldSocket = process.env.INCUS_SOCKET;
  const oldHttps = process.env.INCUS_HTTPS_URL;
  process.env.INCUS_SOCKET = socket;
  delete process.env.INCUS_HTTPS_URL;
  const heard: IncusChange[] = [];
  onIncusChange('kept-networks-spec', (change) => heard.push(change));
  try {
    const { incusRequest } = await import('../src/lib/incus/server');
    await incusRequest('POST', '/1.0/networks', { name: 'yeapp4', type: 'bridge', config: {} });
    await incusRequest('GET', '/1.0/networks/yeapp4');
    await incusRequest('PATCH', '/1.0/instances/youeye-caddy', { devices: {} });
    await incusRequest('DELETE', '/1.0/networks/missing').catch(() => undefined);
    assert.deepEqual(heard, [{ network: 'yeapp4' }, { instance: 'youeye-caddy' }, { network: 'missing' }]);
  } finally {
    onIncusChange('kept-networks-spec', () => undefined);
    if (oldSocket === undefined) delete process.env.INCUS_SOCKET; else process.env.INCUS_SOCKET = oldSocket;
    if (oldHttps === undefined) delete process.env.INCUS_HTTPS_URL; else process.env.INCUS_HTTPS_URL = oldHttps;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
