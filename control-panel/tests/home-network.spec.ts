import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BOX_ADDRESS_UNKNOWN, createDefaultRouteGuard, defaultRouteRepairScript, hasLanInterface, networkOf, type GuardDeps, type GuardInstance,
} from '../src/lib/incus/default-route-guard';
import {
  createHomeNetworkRepair, ensureHomeNetwork, homeNetworkRefusal, installJoinsHomeNetwork, isLanNic, lanNicDevice, newLanHwaddr, readLanParent,
  recordJoinsHomeNetwork, type IncusCall,
} from '../src/lib/market/home-network';
import { applyContainerDevices, planAppDevices, wantedDevices } from '../src/lib/market/app-devices';
import {
  appNetworkDns, createLanDnsKeeper, isLanDnsHook, LAN_DNS_FILE, lanDnsHook, lanDnsOf, lanDnsRawLxc,
} from '../src/lib/market/home-network-dns';
import type { AppManifest, ContainerSpec } from '../src/lib/market/types';

// Apps on the home network: the switch, `yelan`, the plan an install makes, and the default route.

const app = (over: Partial<AppManifest> = {}): AppManifest => ({
  metadata: { id: 'homeassistant', name: 'Home Assistant' },
  containers: [{ name: 'app', type: 'oci', image: 'ghcr.io/example/ha:1', port: 8123, primary: true } as ContainerSpec],
  credentials: [{ label: 'Owner', username: 'owner', password: '{{secret.pw}}' }],
  lan: { reason: 'Finds your smart home devices', discovery: ['mdns'] },
  ...over,
}) as unknown as AppManifest;

test('the switch is on by default for an app that asks, off when the owner says, never for a gate-only app', () => {
  assert.equal(installJoinsHomeNetwork(app(), {}), true);
  assert.equal(installJoinsHomeNetwork(app(), { joinHomeNetwork: false }), false);
  assert.equal(installJoinsHomeNetwork(app({ lan: undefined }), { joinHomeNetwork: true }), false);
  // No sign-in of its own: the gate is its only protection, and its home network address would skip it.
  const gated = app({ credentials: [] });
  assert.equal(homeNetworkRefusal(gated, 'official'), 'no-sign-in');
  assert.equal(installJoinsHomeNetwork(gated, { joinHomeNetwork: true }), false);
  // `public_access: true` counts from every market, the official one and one the owner added, not from a URL app.
  const open = app({ credentials: [], publicAccess: true });
  assert.equal(homeNetworkRefusal(open, 'official'), null);
  assert.equal(homeNetworkRefusal(open, 'custom-1'), null);
  assert.equal(homeNetworkRefusal(open, 'direct:abc'), 'no-sign-in');
});

test('lan0 is a NIC on yelan with a MAC in the Incus range; the record says when the app is on the home network', () => {
  const hwaddr = newLanHwaddr(() => Buffer.from([0xab, 0x01, 0xff]));
  assert.equal(hwaddr, '10:66:6a:ab:01:ff');
  assert.deepEqual(lanNicDevice(hwaddr), { type: 'nic', network: 'yelan', name: 'lan0', hwaddr });
  assert.throws(() => lanNicDevice('00:11:22:33:44:55'));
  assert.equal(isLanNic('lan0', lanNicDevice(hwaddr)), true);
  assert.equal(isLanNic('lan0', { type: 'nic', network: 'yeapp3', name: 'lan0' }), false);
  assert.equal(recordJoinsHomeNetwork({ lan: { enabled: true, hwaddr } }), true);
  assert.equal(recordJoinsHomeNetwork({ lan: { enabled: false, hwaddr } }), false);
  assert.equal(recordJoinsHomeNetwork({ lan: { enabled: true, hwaddr: 'x' } }), false);
});

test("Spine's answer is checked: a wired interface with its addresses, or the reason there is none", async () => {
  assert.deepEqual(await readLanParent(async () => ({ kind: 'wired', interface: 'enp1s0', address: '192.0.2.10', gateway: '192.0.2.1' })),
    { kind: 'wired', interface: 'enp1s0', address: '192.0.2.10', gateway: '192.0.2.1' });
  const wifi = await readLanParent(async () => ({ kind: 'wireless', detail: 'The box is on Wi-Fi: apps can join the home network only over a network cable.' }));
  assert.equal(wifi.kind, 'wireless');
  assert.match(wifi.detail ?? '', /Wi-Fi/);
  // No usable answer, or Spine could not be read: unknown (try again), never "no cable".
  assert.equal((await readLanParent(async () => ({ kind: 'wired', interface: 'x; reboot' }))).kind, 'unknown');
  assert.equal((await readLanParent(async () => { throw new Error('down'); })).kind, 'unknown');
});

function fakeNetworks(initial?: Record<string, unknown>) {
  let network = initial;
  const calls: string[] = [];
  const incus: IncusCall = async <T,>(method: string, path: string, body?: unknown) => {
    calls.push(`${method} ${path}`);
    if (method === 'GET') return network ? { type: 'sync', metadata: structuredClone(network) as T } : { type: 'error', status_code: 404, error: 'not found' };
    if (method === 'POST') network = { type: (body as { type: string }).type, config: (body as { config: unknown }).config };
    if (method === 'PATCH') network = { ...network, config: { ...(network?.config as object), ...(body as { config: object }).config } };
    return { type: 'sync' };
  };
  return { incus, calls, get network() { return network; } };
}

test('yelan is created on first need, moved to a new wired interface, and never taken over from someone else', async () => {
  const fresh = fakeNetworks();
  await ensureHomeNetwork({ kind: 'wired', interface: 'enp1s0' }, fresh.incus);
  assert.deepEqual(fresh.network, { type: 'macvlan', config: { parent: 'enp1s0', 'user.youeye.kind': 'home-network' } });
  assert.ok(fresh.calls.includes('POST /1.0/networks'));
  await ensureHomeNetwork({ kind: 'wired', interface: 'enp1s0' }, fresh.incus);
  assert.equal(fresh.calls.filter((call) => !call.startsWith('GET')).length, 1, 'already there: nothing changes');
  await ensureHomeNetwork({ kind: 'wired', interface: 'enp2s0' }, fresh.incus);
  assert.equal((fresh.network as { config: Record<string, string> }).config.parent, 'enp2s0');
  const foreign = fakeNetworks({ type: 'macvlan', config: { parent: 'enp1s0' } });
  await assert.rejects(ensureHomeNetwork({ kind: 'wired', interface: 'enp1s0' }, foreign.incus), /YouEye did not create/);
  await assert.rejects(ensureHomeNetwork({ kind: 'wireless', detail: 'The box is on Wi-Fi.' }, fakeNetworks().incus), /Wi-Fi/);
});

const wired = async () => ({ kind: 'wired' as const, interface: 'enp1s0', address: '192.0.2.10', gateway: '192.0.2.1' });
const wifi = async () => ({ kind: 'wireless' as const, detail: 'The box is on Wi-Fi: apps can join the home network only over a network cable.' });

test('an install plans lan0 by default; a Wi-Fi box refuses an explicit switch, warns otherwise', async () => {
  const plan = await planAppDevices(app(), {}, { restoring: false, lanParent: wired });
  assert.match(plan.lan?.hwaddr ?? '', /^10:66:6a:/);
  assert.deepEqual(plan.lanRecord, { enabled: true, hwaddr: plan.lan?.hwaddr });
  await assert.rejects(planAppDevices(app(), { joinHomeNetwork: true }, { restoring: false, lanParent: wifi }), /Wi-Fi/);
  const quiet = await planAppDevices(app(), {}, { restoring: false, lanParent: wifi });
  assert.equal(quiet.lan, undefined);
  assert.deepEqual(quiet.lanRecord, { enabled: false });
  assert.match(quiet.warnings[0], /installed without joining it/);
  // A restore keeps the MAC (the router gives the same address back), and never fails on a Wi-Fi box.
  const kept = await planAppDevices(app(), { joinHomeNetwork: true, restoredLanHwaddr: '10:66:6a:00:00:01' }, { restoring: true, lanParent: wired });
  assert.equal(kept.lan?.hwaddr, '10:66:6a:00:00:01');
  const restoredOnWifi = await planAppDevices(app(), { joinHomeNetwork: true, restoredLanHwaddr: '10:66:6a:00:00:01' }, { restoring: true, lanParent: wifi });
  assert.deepEqual(restoredOnWifi.lanRecord, { enabled: false, hwaddr: '10:66:6a:00:00:01' });
  // A reinstall that kept the data keeps the MAC its record had; switched off, the record keeps it for later.
  const off = await planAppDevices(app(), { joinHomeNetwork: false }, { restoring: false, retainedHwaddr: '10:66:6a:00:00:02', lanParent: wired });
  assert.deepEqual(off.lanRecord, { enabled: false, hwaddr: '10:66:6a:00:00:02' });
  // An app without `lan:` records nothing; a gate-only one never joins.
  assert.equal((await planAppDevices(app({ lan: undefined }), {}, { restoring: false, lanParent: wired })).lanRecord, undefined);
  assert.equal((await planAppDevices(app({ credentials: [] }), { joinHomeNetwork: true }, { restoring: false, lanParent: wired })).lan, undefined);
});

type Devices = Record<string, Record<string, string>>;
/** The app network `yeapp4` of the fakes: gateway 10.76.0.33, YouEye's domain. */
const APP_NETWORK = { 'ipv4.address': '10.76.0.33/27', 'dns.domain': 'youeye', 'user.youeye.kind': 'app-network' };
function fakeInstance(devices: Devices, config: Record<string, string> = {}) {
  let current = structuredClone(devices);
  let currentConfig = structuredClone(config);
  const puts: Devices[] = [];
  return {
    deps: {
      incus: async <T,>(method: string, path: string, body?: unknown) => {
        if (method === 'PUT') {
          const put = body as { devices: Devices; config: Record<string, string> };
          current = structuredClone(put.devices);
          currentConfig = structuredClone(put.config);
          puts.push(current);
          return { type: 'sync' };
        }
        if (path === '/1.0/networks/yeapp4') return { type: 'sync', metadata: { config: APP_NETWORK } as T };
        return { type: 'sync', metadata: { name: 'homeassistant', config: structuredClone(currentConfig), devices: structuredClone(current) } as T };
      },
      wait: async () => undefined,
    },
    puts,
    get devices() { return current; },
    get config() { return currentConfig; },
  };
}

test('applying devices touches only lan0 and usb-* devices, and nothing when they are already right', async () => {
  const eth0 = { type: 'nic', network: 'yeapp4', name: 'eth0' };
  const instance = fakeInstance({ eth0, root: { type: 'disk', path: '/', pool: 'default' } });
  const wanted = wantedDevices('app', true, [{ name: 'zigbee', kind: 'serial', label: 'Zigbee radio', path: '/dev/ttyUSB0', container: 'app' }],
    [{ name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-Example_Zigbee-if00-port0' }],
    '10:66:6a:00:00:01');
  assert.equal(await applyContainerDevices('homeassistant', wanted, instance.deps), true);
  assert.deepEqual(instance.devices, {
    eth0, root: { type: 'disk', path: '/', pool: 'default' },
    'usb-zigbee': { type: 'unix-char', source: '/dev/serial/by-id/usb-Example_Zigbee-if00-port0', path: '/dev/ttyUSB0', required: 'false' },
    lan0: { type: 'nic', network: 'yelan', name: 'lan0', hwaddr: '10:66:6a:00:00:01' },
  });
  // With lan0 comes the hook that keeps the router's DNS server out of resolv.conf, with the app network's own.
  assert.deepEqual(lanDnsOf(instance.config['raw.lxc']), { nameserver: '10.76.0.33', domain: 'youeye' });
  assert.equal(await applyContainerDevices('homeassistant', wanted, instance.deps), false);
  assert.equal(instance.puts.length, 1);
  // Leaving the home network and taking the device away, and the hook with it.
  assert.equal(await applyContainerDevices('homeassistant', { usb: {}, lan: null }, instance.deps), true);
  assert.deepEqual(Object.keys(instance.devices).sort(), ['eth0', 'root']);
  assert.equal(instance.config['raw.lxc'], undefined);
  // An app already on the home network without the hook (installed before it) gets it with the next device change;
  // another raw.lxc line stays as it is.
  const older = fakeInstance({ eth0, root: { type: 'disk', path: '/', pool: 'default' }, lan0: lanNicDevice('10:66:6a:00:00:01') },
    { 'raw.lxc': 'lxc.apparmor.allow_nesting = 1\n' });
  assert.equal(await applyContainerDevices('homeassistant', { usb: {}, lan: lanNicDevice('10:66:6a:00:00:01') }, older.deps), true);
  assert.equal(older.config['raw.lxc'], `lxc.apparmor.allow_nesting = 1\n${lanDnsHook({ nameserver: '10.76.0.33', domain: 'youeye' })}\n`);
  // A device of that name YouEye did not make is never replaced.
  const foreign = fakeInstance({ eth0, lan0: { type: 'disk', path: '/mnt', source: '/srv' } });
  await assert.rejects(applyContainerDevices('homeassistant', { usb: {}, lan: lanNicDevice('10:66:6a:00:00:01') }, foreign.deps), /did not make/);
});

// The repair script for an app on the home network, in a real shell with a fake `ip` keeping the table in a file.
function runLanRepair(routes: string[], options: { lanAddressed?: boolean; boxAddress?: string | null; gateway?: string; previousBoxAddress?: string; systemNetwork?: string } = {}) {
  const { lanAddressed = true } = options;
  const dir = mkdtempSync(join(tmpdir(), 'ye296-'));
  try {
    const table = join(dir, 'routes');
    writeFileSync(table, routes.map((route) => `${route}\n`).join(''));
    writeFileSync(join(dir, 'ip'), [
      '#!/bin/sh',
      `T='${table}'`,
      '[ "$1" = -4 ] && shift',
      'if [ "$1" = addr ]; then',
      '  [ "$4" = eth0 ] && echo "    inet 10.76.0.34/27 scope global eth0"',
      `  [ "$4" = lan0 ] && ${lanAddressed ? 'echo "    inet 192.0.2.57/24 scope global lan0"' : 'true'}`,
      '  exit 0',
      'fi',
      '[ "$1" = route ] || exit 1; shift',
      'case "$1" in',
      '  show) cat "$T" ;;',
      `  get) if [ "$2" = 192.0.2.1 ]; then ${lanAddressed ? 'echo "$2 dev lan0 src 192.0.2.57"' : 'echo "$2 via 10.76.0.33 dev eth0"'}; else echo "$2 dev eth0 src 10.76.0.34"; fi ;;`,
      '  replace) shift; grep -v "^$1 " "$T" > "$T.n"; mv "$T.n" "$T"; echo "$*" >> "$T" ;;',
      '  add) shift; grep -q "^default " "$T" && [ "$1" = default ] && exit 2; echo "$*" >> "$T" ;;',
      '  del) shift; grep -q "^$* *$" "$T" || exit 2; grep -v "^$* *$" "$T" > "$T.n"; mv "$T.n" "$T" ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'));
    chmodSync(join(dir, 'ip'), 0o755);
    for (const tool of ['cat', 'grep', 'mv']) {
      symlinkSync(spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim(), join(dir, tool));
    }
    const lan = {
      ...(options.boxAddress === null ? {} : { boxAddress: options.boxAddress ?? '192.0.2.10' }),
      gateway: options.gateway ?? '192.0.2.1',
      ...(options.previousBoxAddress ? { previousBoxAddress: options.previousBoxAddress } : {}),
      ...(options.systemNetwork ? { systemNetwork: options.systemNetwork } : {}),
    };
    const run = spawnSync('/bin/sh', ['-c', defaultRouteRepairScript([], '10.76.0.33', lan)], { env: { PATH: dir }, encoding: 'utf8' });
    return { exit: run.status, stdout: run.stdout.trim(), routes: readFileSync(table, 'utf8').split('\n').filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('on the home network the default goes through lan0 and the box is reached through eth0', () => {
  const moved = runLanRepair(['default via 10.76.0.33 dev eth0', '10.76.0.32/27 dev eth0 scope link', '192.0.2.0/24 dev lan0 scope link']);
  assert.equal(moved.exit, 0);
  assert.deepEqual(moved.routes, ['10.76.0.32/27 dev eth0 scope link', '192.0.2.0/24 dev lan0 scope link',
    '192.0.2.10 via 10.76.0.33 dev eth0', 'default via 192.0.2.1 dev lan0']);
  assert.equal(moved.stdout, 'added the route to the box through eth0\nmoved the default route to lan0');
  // Already right: nothing is changed or said.
  const again = runLanRepair(moved.routes);
  assert.deepEqual([again.exit, again.stdout, again.routes], [0, '', moved.routes]);
  // Without a lease on lan0 it is the usual repair: the default stays (or comes back) through eth0.
  const unleased = runLanRepair(['10.76.0.32/27 dev eth0 scope link'], { lanAddressed: false });
  assert.equal(unleased.exit, 0);
  assert.deepEqual(unleased.routes, ['10.76.0.32/27 dev eth0 scope link', 'default via 10.76.0.33 dev eth0']);
  assert.throws(() => defaultRouteRepairScript([], '10.76.0.33', { boxAddress: '192.0.2.10; reboot' }));
});

test("on the home network the system network's answers go back through eth0 (the Control Panel's health checks)", () => {
  const start = ['default via 192.0.2.1 dev lan0', '10.76.0.32/27 dev eth0 scope link', '192.0.2.0/24 dev lan0 scope link'];
  const repaired = runLanRepair(start, { systemNetwork: '10.23.221.0/24' });
  assert.equal(repaired.exit, 0);
  assert.deepEqual(repaired.routes, [...start, '10.23.221.0/24 via 10.76.0.33 dev eth0', '192.0.2.10 via 10.76.0.33 dev eth0']);
  assert.equal(repaired.stdout, 'added the route to the system network through eth0\nadded the route to the box through eth0');
  const again = runLanRepair(repaired.routes, { systemNetwork: '10.23.221.0/24' });
  assert.deepEqual([again.exit, again.stdout, again.routes], [0, '', repaired.routes]);
  // The box's address unknown: the system network's route is there, the repair is tried again for the rest.
  const unknown = runLanRepair(start, { systemNetwork: '10.23.221.0/24', boxAddress: null });
  assert.equal(unknown.exit, BOX_ADDRESS_UNKNOWN);
  assert.deepEqual(unknown.routes, [...start, '10.23.221.0/24 via 10.76.0.33 dev eth0']);
  // Without a lease on lan0 yet the route is there already: a lease that comes after the last repair moves the default
  // to lan0 by itself, and the Control Panel's checks still get their answers.
  const unleased = runLanRepair(['10.76.0.32/27 dev eth0 scope link'], { lanAddressed: false, systemNetwork: '10.23.221.0/24' });
  assert.deepEqual(unleased.routes, ['10.76.0.32/27 dev eth0 scope link', '10.23.221.0/24 via 10.76.0.33 dev eth0', 'default via 10.76.0.33 dev eth0']);
  assert.throws(() => defaultRouteRepairScript([], '10.76.0.33', { boxAddress: '192.0.2.10', systemNetwork: '10.23.221.0/24; reboot' }));
  assert.equal(networkOf('10.23.221.1/24'), '10.23.221.0/24');
  assert.equal(networkOf('10.76.0.33/27'), '10.76.0.32/27');
  assert.equal(networkOf('10.23.221.1'), undefined);
  assert.equal(networkOf('300.1.1.1/24'), undefined);
});

test('the guard repairs a container on the home network even without side NICs, with the box address from Spine', async () => {
  const instance: GuardInstance = {
    name: 'homeassistant', type: 'container', status: 'Running',
    expanded_devices: { eth0: { type: 'nic', network: 'yeapp4', name: 'eth0' }, lan0: lanNicDevice('10:66:6a:00:00:01') },
  };
  assert.equal(hasLanInterface(instance), true);
  const scripts: string[] = [];
  const deps: GuardDeps = {
    incus: async <T,>(_method: string, path: string) => {
      if (path === '/1.0/networks/incusbr0') return { type: 'sync', metadata: { config: { 'ipv4.address': '10.23.221.1/24' } } as T };
      if (path.startsWith('/1.0/networks/')) return { type: 'sync', metadata: { config: { 'ipv4.address': '10.76.0.33/27' } } as T };
      if (path.endsWith('/state')) {
        return { type: 'sync', metadata: { pid: 7, network: {
          eth0: { addresses: [{ family: 'inet', address: '10.76.0.34' }] }, lan0: { addresses: [{ family: 'inet', address: '192.0.2.57' }] },
        } } as T };
      }
      return { type: 'sync', metadata: instance as T };
    },
    exec: async (_name, script) => { scripts.push(script); return { exitCode: 0, stdout: '', stderr: '' }; },
    sleep: async () => undefined,
    log: () => undefined,
    lanParent: async () => ({ address: '192.0.2.10', gateway: '192.0.2.1' }),
  };
  assert.equal(await createDefaultRouteGuard(deps).settleAndRepair('homeassistant', 'instance-started'), 'unchanged');
  assert.ok(scripts.length > 0);
  assert.match(scripts[0], /route replace '192\.0\.2\.10' via '10\.76\.0\.33' dev eth0/);
  assert.match(scripts[0], /route replace default via '192\.0\.2\.1' dev lan0/);
  assert.match(scripts[0], /route replace '10\.23\.221\.0\/24' via '10\.76\.0\.33' dev eth0/);
});

test("the system network unknown: the rest of the repair still runs, and the repair is tried again", async () => {
  const instance: GuardInstance = {
    name: 'homeassistant', type: 'container', status: 'Running',
    expanded_devices: { eth0: { type: 'nic', network: 'yeapp4', name: 'eth0' }, lan0: lanNicDevice('10:66:6a:00:00:01') },
  };
  const scripts: string[] = [];
  const logs: string[] = [];
  let incusbr0Reads = 0;
  const deps: GuardDeps = {
    incus: async <T,>(_method: string, path: string) => {
      if (path === '/1.0/networks/incusbr0') {
        incusbr0Reads += 1;
        return incusbr0Reads === 1
          ? { type: 'error', error: 'not ready', error_code: 503 } as never
          : { type: 'sync', metadata: { config: { 'ipv4.address': '10.23.221.1/24' } } as T };
      }
      if (path.startsWith('/1.0/networks/')) return { type: 'sync', metadata: { config: { 'ipv4.address': '10.76.0.33/27' } } as T };
      if (path.endsWith('/state')) {
        return { type: 'sync', metadata: { pid: 7, network: {
          eth0: { addresses: [{ family: 'inet', address: '10.76.0.34' }] }, lan0: { addresses: [{ family: 'inet', address: '192.0.2.57' }] },
        } } as T };
      }
      return { type: 'sync', metadata: instance as T };
    },
    exec: async (_name, script) => { scripts.push(script); return { exitCode: 0, stdout: '', stderr: '' }; },
    sleep: async () => undefined,
    log: (line) => { logs.push(line); },
    lanParent: async () => ({ address: '192.0.2.10', gateway: '192.0.2.1' }),
  };
  await createDefaultRouteGuard(deps).settleAndRepair('homeassistant', 'instance-started');
  // The first try ran without the route (the eth0 default and the box's route never wait on it) and counted as failed.
  assert.ok(scripts.length >= 2);
  assert.doesNotMatch(scripts[0], /10\.23\.221/);
  assert.match(scripts[0], /route replace '192\.0\.2\.10' via '10\.76\.0\.33' dev eth0/);
  assert.match(scripts[0], /restored the default route through eth0/);
  assert.ok(logs.some((line) => /no IPv4 subnet for incusbr0/.test(line)));
  // The next try has it.
  assert.match(scripts[1], /route replace '10\.23\.221\.0\/24' via '10\.76\.0\.33' dev eth0/);
});

test('the box address unknown: with a lease on lan0 nothing changes and the repair fails; without one it is the usual repair', () => {
  const leased = ['default via 192.0.2.1 dev lan0', '10.76.0.32/27 dev eth0 scope link', '192.0.2.0/24 dev lan0 scope link'];
  const unknown = runLanRepair(leased, { boxAddress: null });
  assert.equal(unknown.exit, BOX_ADDRESS_UNKNOWN);
  assert.deepEqual(unknown.routes, leased);
  const unleased = runLanRepair(['10.76.0.32/27 dev eth0 scope link'], { boxAddress: null, lanAddressed: false });
  assert.equal(unleased.exit, 0);
  assert.deepEqual(unleased.routes, ['10.76.0.32/27 dev eth0 scope link', 'default via 10.76.0.33 dev eth0']);
});

test("the box's address changed: the old route to it goes, the new one comes", () => {
  const before = ['10.76.0.32/27 dev eth0 scope link', '192.0.2.0/24 dev lan0 scope link',
    '192.0.2.10 via 10.76.0.33 dev eth0', 'default via 192.0.2.1 dev lan0'];
  const moved = runLanRepair(before, { boxAddress: '192.0.2.11', previousBoxAddress: '192.0.2.10' });
  assert.equal(moved.exit, 0);
  assert.deepEqual(moved.routes, ['10.76.0.32/27 dev eth0 scope link', '192.0.2.0/24 dev lan0 scope link',
    'default via 192.0.2.1 dev lan0', '192.0.2.11 via 10.76.0.33 dev eth0']);
  assert.equal(moved.stdout, 'removed the old route to the box (192.0.2.10)\nadded the route to the box through eth0');
  assert.throws(() => defaultRouteRepairScript([], '10.76.0.33', { boxAddress: '192.0.2.11', previousBoxAddress: '1; reboot' }));
});

test('a failed read of the box address is retried until it is known, said once; a changed address is repaired by the sweep', async () => {
  const instance: GuardInstance = {
    name: 'homeassistant', type: 'container', status: 'Running',
    expanded_devices: { eth0: { type: 'nic', network: 'yeapp4', name: 'eth0' }, lan0: lanNicDevice('10:66:6a:00:00:01') },
  };
  const scripts: string[] = [];
  const logs: string[] = [];
  let box: { address?: string; gateway?: string } | 'throw' | undefined = 'throw';
  const deps: GuardDeps = {
    incus: async <T,>(_method: string, path: string) => {
      if (path === '/1.0/instances?recursion=1') return { type: 'sync', metadata: [instance] as T };
      if (path.startsWith('/1.0/networks/')) return { type: 'sync', metadata: { config: { 'ipv4.address': '10.76.0.33/27' } } as T };
      if (path.endsWith('/state')) {
        return { type: 'sync', metadata: { pid: 7, network: {
          eth0: { addresses: [{ family: 'inet', address: '10.76.0.34' }] }, lan0: { addresses: [{ family: 'inet', address: '192.0.2.57' }] },
        } } as T };
      }
      return { type: 'sync', metadata: instance as T };
    },
    // The container has a lease on lan0: a script without the box address stops at BOX_ADDRESS_UNKNOWN.
    exec: async (_name, script) => {
      scripts.push(script);
      return { exitCode: script.includes(`exit ${BOX_ADDRESS_UNKNOWN}`) ? BOX_ADDRESS_UNKNOWN : 0, stdout: '', stderr: '' };
    },
    sleep: async () => undefined,
    log: (message) => { logs.push(message); },
    lanParent: async () => {
      if (box === 'throw') throw new Error('Spine is restarting');
      return box;
    },
  };
  const guard = createDefaultRouteGuard(deps);
  // Spine fails, then answers without an address: every attempt fails, the start is not recorded, one line is said.
  assert.equal(await guard.settleAndRepair('homeassistant', 'instance-started'), 'failed');
  box = undefined;
  await guard.sweep('periodic');
  assert.equal(scripts.length, 8, 'four attempts per round, the sweep tried again');
  assert.equal(logs.filter((line) => /address there is not known yet/.test(line)).length, 1);
  // Spine answers: the next sweep adds the route and records the start.
  box = { address: '192.0.2.10', gateway: '192.0.2.1' };
  await guard.sweep('periodic');
  assert.match(scripts.at(-1) ?? '', /route replace '192\.0\.2\.10' via '10\.76\.0\.33' dev eth0/);
  assert.ok(logs.some((line) => /known again \(192\.0\.2\.10\)/.test(line)));
  const recorded = scripts.length;
  await guard.sweep('periodic');
  assert.equal(scripts.length, recorded, 'same start, same address: nothing to do');
  // The box got another address while the app runs: the sweep repairs it, removing the old route.
  box = { address: '192.0.2.11', gateway: '192.0.2.1' };
  await guard.sweep('periodic');
  // The first repair of that round removes the old route; its late check finds the new one in place.
  const changed = scripts.slice(recorded);
  assert.match(changed[0] ?? '', /route del '192\.0\.2\.10' via '10\.76\.0\.33' dev eth0/);
  assert.match(changed[0] ?? '', /route replace '192\.0\.2\.11' via '10\.76\.0\.33' dev eth0/);
  assert.ok(changed.slice(1).every((script) => !script.includes('route del')));
  const after = scripts.length;
  await guard.sweep('periodic');
  assert.equal(scripts.length, after);
});

function fakeHomeNetwork(options: { parent?: string; hostInterfaces: string[]; spine: Awaited<ReturnType<typeof readLanParent>> }) {
  let yelan: Record<string, unknown> | undefined = options.parent === undefined ? undefined
    : { type: 'macvlan', config: { parent: options.parent, 'user.youeye.kind': 'home-network' } };
  const calls: string[] = [];
  const logs: string[] = [];
  const started: string[] = [];
  const restarted: string[] = [];
  const instances = [
    { name: 'homeassistant', status: 'Stopped', config: { 'user.youeye.app_id': 'homeassistant' }, expanded_devices: { lan0: lanNicDevice('10:66:6a:00:00:01') } },
    { name: 'zigbee2mqtt', status: 'Running', config: { 'user.youeye.app_id': 'zigbee2mqtt' }, expanded_devices: { lan0: lanNicDevice('10:66:6a:00:00:02') } },
    { name: 'sonarr', status: 'Stopped', config: { 'user.youeye.app_id': 'sonarr' }, expanded_devices: {} },
  ];
  const incus: IncusCall = async <T,>(method: string, path: string, body?: unknown) => {
    calls.push(`${method} ${path}`);
    if (path === '/1.0/networks/yelan') {
      if (method === 'PATCH') {
        yelan = { ...yelan, config: { ...(yelan?.config as object), ...(body as { config: object }).config } };
        return { type: 'sync' };
      }
      return yelan ? { type: 'sync', metadata: structuredClone(yelan) as T } : { type: 'error', status_code: 404, error: 'not found' };
    }
    if (path === '/1.0/instances?recursion=1') return { type: 'sync', metadata: instances as T };
    const host = /^\/1\.0\/networks\/(.+)$/.exec(path)?.[1];
    if (host && options.hostInterfaces.includes(host)) return { type: 'sync', metadata: { managed: false } as T };
    return { type: 'error', status_code: 404, error: 'not found' };
  };
  const repair = createHomeNetworkRepair({
    incus, lanParent: async () => options.spine, log: (message) => { logs.push(message); }, startApp: (appId) => { started.push(appId); },
    restartApp: (appId) => { restarted.push(appId); },
  });
  return { repair, calls, logs, started, restarted, get yelan() { return yelan; } };
}

test("yelan moves to the box's wired interface when its own is gone, and the apps on it are asked to start", async () => {
  const wiredNow = { kind: 'wired' as const, interface: 'enp2s0', address: '192.0.2.10', gateway: '192.0.2.1' };
  // No app ever joined: nothing to look at.
  const none = fakeHomeNetwork({ hostInterfaces: ['enp2s0'], spine: wiredNow });
  assert.equal(await none.repair.check(), 'none');
  assert.deepEqual(none.calls, ['GET /1.0/networks/yelan']);
  // The parent is still there and nothing says it lost its link: nothing changes.
  const fine = fakeHomeNetwork({ parent: 'enp1s0', hostInterfaces: ['enp1s0'], spine: wiredNow });
  assert.equal(await fine.repair.check(), 'ok');
  assert.equal(await fine.repair.check(), 'ok');
  assert.ok(!fine.calls.some((call) => !call.startsWith('GET')));
  // A new network card: enp1s0 is gone, the box is wired on enp2s0.
  const moved = fakeHomeNetwork({ parent: 'enp1s0', hostInterfaces: ['enp2s0'], spine: wiredNow });
  assert.equal(await moved.repair.check(), 'moved');
  assert.equal((moved.yelan as { config: Record<string, string> }).config.parent, 'enp2s0');
  assert.deepEqual(moved.started, ['homeassistant'], 'the stopped app on yelan starts');
  assert.deepEqual(moved.restarted, ['zigbee2mqtt'], 'the running one has lan0 on the old interface until it restarts');
  assert.ok(moved.logs.some((line) => /moved from enp1s0, which is gone, to the box's wired interface enp2s0/.test(line)));
  assert.equal(await moved.repair.check(), 'ok', 'once moved, nothing more');
  // Gone, and the box has no wired interface (Wi-Fi only now): said once, nothing changed, tried again later.
  const stuck = fakeHomeNetwork({ parent: 'enp1s0', hostInterfaces: [], spine: { kind: 'wireless', detail: 'The box is on Wi-Fi.' } });
  assert.equal(await stuck.repair.check(), 'unavailable');
  assert.equal(await stuck.repair.check(), 'unavailable');
  assert.equal(stuck.logs.length, 1);
  assert.match(stuck.logs[0], /enp1s0 is gone .*\(The box is on Wi-Fi\.\)/);
  assert.ok(!stuck.calls.some((call) => call.startsWith('PATCH')));
  assert.deepEqual(stuck.started, []);
});

test('yelan follows the network cable to another port, once the old one has had no link for two checks', async () => {
  const cable = (port: string, ...withoutLink: string[]) => (
    { kind: 'wired' as const, interface: port, address: '192.0.2.10', gateway: '192.0.2.1', withoutLink });
  const spine = { spine: cable('enp2s0', 'enp1s0') as Awaited<ReturnType<typeof readLanParent>> };
  const box = fakeHomeNetwork({ parent: 'enp1s0', hostInterfaces: ['enp1s0', 'enp2s0'], get spine() { return spine.spine; } });
  const parentNow = () => (box.yelan as { config: Record<string, string> }).config.parent;
  assert.equal(await box.repair.check(), 'ok', 'the first check only notes it');
  // The link is back for one check: the count starts again.
  spine.spine = cable('enp2s0');
  assert.equal(await box.repair.check(), 'ok');
  spine.spine = cable('enp2s0', 'enp1s0');
  assert.equal(await box.repair.check(), 'ok');
  assert.equal(parentNow(), 'enp1s0');
  assert.equal(await box.repair.check(), 'moved');
  assert.equal(parentNow(), 'enp2s0');
  assert.deepEqual([box.started, box.restarted], [['homeassistant'], ['zigbee2mqtt']]);
  assert.ok(box.logs.some((line) => /moved from enp1s0, which has no cable, to the box's wired interface enp2s0/.test(line)));
  assert.equal(await box.repair.check(), 'ok', 'once moved, nothing more');
  // Its own port has no link and the box has no other network, or Wi-Fi: it stays, with no line in the log.
  for (const now of [{ kind: 'none' as const }, { kind: 'wireless' as const }, { kind: 'unknown' as const }, cable('enp1s0', 'enp2s0')]) {
    const stays = fakeHomeNetwork({ parent: 'enp1s0', hostInterfaces: ['enp1s0', 'enp2s0'], spine: now });
    assert.equal(await stays.repair.check(), 'ok');
    assert.equal(await stays.repair.check(), 'ok');
    assert.ok(!stays.calls.some((call) => call.startsWith('PATCH')), JSON.stringify(now));
    assert.deepEqual(stays.logs, []);
  }
  // What Spine says, read: only names an interface can have; an older Spine says nothing.
  const answer = { kind: 'wired', interface: 'enp2s0' };
  assert.deepEqual((await readLanParent(async () => ({ ...answer, without_link: ['enp1s0', 7, '../x'] }))).withoutLink, ['enp1s0']);
  assert.equal((await readLanParent(async () => answer)).withoutLink, undefined);
});

// DNS on the home network: the hook in raw.lxc, run as LXC runs it, and the keeper for apps already there.

const DNS = { nameserver: '10.76.0.33', domain: 'youeye' };

test('the hook is one raw.lxc line with the app network server; other lines stay, a changed server replaces it', () => {
  const hook = lanDnsHook(DNS);
  assert.ok(hook.startsWith("lxc.hook.mount = /bin/sh -c '") && hook.endsWith("'") && !hook.includes('\n'));
  assert.equal(hook.slice("lxc.hook.mount = /bin/sh -c '".length, -1).includes("'"), false, 'no single quote inside sh -c');
  assert.ok(isLanDnsHook(hook));
  assert.equal(lanDnsRawLxc(undefined, DNS), `${hook}\n`);
  assert.equal(lanDnsRawLxc(`${hook}\n`, DNS), `${hook}\n`);
  assert.equal(lanDnsRawLxc(`${hook}\n`, null), '');
  const other = 'lxc.init.cmd = /bin/sh -c "sleep infinity"';
  const moved = lanDnsRawLxc(`${other}\n${lanDnsHook({ nameserver: '10.76.0.1', domain: 'youeye' })}\n\n`, DNS);
  assert.equal(moved, `${other}\n${hook}\n`);
  assert.deepEqual(lanDnsOf(moved), DNS);
  assert.equal(lanDnsRawLxc(`${other}\n${hook}`, null), `${other}\n`);
  assert.equal(lanDnsOf(other), null);
  assert.throws(() => lanDnsHook({ nameserver: '10.76.0.1; reboot', domain: 'youeye' }), /gateway/);
  assert.throws(() => lanDnsHook({ nameserver: '10.76.0.1', domain: "youeye' x" }), /domain/);
});

/** Runs the hook as LXC does (`exec <hook>` in /bin/sh) on a fake root, with a `mount` that only notes its arguments. */
function runDnsHook(setup: (root: string, outside: string) => void, options: { rootfs?: string; mountFails?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'it71-'));
  try {
    const root = join(dir, 'rootfs');
    const outside = join(dir, 'host');
    const bin = join(dir, 'bin');
    for (const path of [join(root, 'etc'), outside, bin]) spawnSync('/bin/mkdir', ['-p', path]);
    writeFileSync(join(root, 'etc', 'resolv.conf'), 'nameserver 192.0.2.1\nnameserver 10.76.0.33\n');
    writeFileSync(join(outside, 'canary'), 'canary\n');
    setup(root, outside);
    const log = join(dir, 'mount.log');
    writeFileSync(join(bin, 'mount'), `#!/bin/sh\necho "$*" >> '${log}'\n[ -L "$2" ] && echo "source is a link" >> '${log}'\nexit ${options.mountFails ? 32 : 0}\n`);
    chmodSync(join(bin, 'mount'), 0o755);
    symlinkSync(spawnSync('/bin/sh', ['-c', 'command -v rm'], { encoding: 'utf8' }).stdout.trim(), join(bin, 'rm'));
    const command = lanDnsHook(DNS).slice('lxc.hook.mount = '.length);
    const run = spawnSync('/bin/sh', ['-c', `exec ${command}`], {
      env: { PATH: bin, LXC_ROOTFS_MOUNT: options.rootfs ?? root }, encoding: 'utf8',
    });
    const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
    return {
      exit: run.status, stderr: run.stderr.trim(), mounts: (read(log) ?? '').split('\n').filter(Boolean),
      file: read(join(root, LAN_DNS_FILE)), canary: read(join(outside, 'canary')), outside: spawnSync('/bin/ls', [outside], { encoding: 'utf8' }).stdout.trim(),
      root,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the hook puts a file with only the app network server over resolv.conf, and never follows a link the app made', () => {
  const plain = runDnsHook(() => undefined);
  assert.equal(plain.exit, 0);
  assert.equal(plain.file, 'nameserver 10.76.0.33\ndomain youeye\n');
  assert.deepEqual(plain.mounts, [`--bind ${plain.root}${LAN_DNS_FILE} ${plain.root}/etc/resolv.conf`]);
  assert.equal(plain.stderr, '');
  // The app made the file a link to a host file: the link goes, the host file is untouched, a new file is bound.
  const linked = runDnsHook((root, outside) => symlinkSync(join(outside, 'canary'), join(root, LAN_DNS_FILE)));
  assert.equal(linked.canary, 'canary\n');
  assert.equal(linked.file, 'nameserver 10.76.0.33\ndomain youeye\n');
  assert.equal(linked.mounts.length, 1);
  // /etc itself a link out of the root: nothing is written or mounted, the app still starts (exit 0) with Incus's file.
  const etcLinked = runDnsHook((root, outside) => {
    rmSync(join(root, 'etc'), { recursive: true });
    symlinkSync(outside, join(root, 'etc'));
  });
  assert.deepEqual([etcLinked.exit, etcLinked.mounts, etcLinked.outside], [0, [], 'canary']);
  assert.match(etcLinked.stderr, /DNS was not put in place/);
  // A directory where the file goes, a failing mount, no root: the same.
  const directory = runDnsHook((root) => spawnSync('/bin/mkdir', [join(root, LAN_DNS_FILE)]));
  assert.deepEqual([directory.exit, directory.mounts], [0, []]);
  assert.match(directory.stderr, /DNS was not put in place/);
  const failing = runDnsHook(() => undefined, { mountFails: true });
  assert.equal(failing.exit, 0);
  assert.match(failing.stderr, /DNS was not put in place/);
  const rootless = runDnsHook(() => undefined, { rootfs: '' });
  assert.deepEqual([rootless.exit, rootless.mounts], [0, []]);
});

test('the app network DNS is read from the network eth0 is on, and only from a YouEye app network', async () => {
  const networks: Record<string, Record<string, string>> = {
    yeapp4: APP_NETWORK,
    yeapp5: { 'ipv4.address': '10.76.0.65/27', 'user.youeye.kind': 'app-network' },
    incusbr0: { 'ipv4.address': '10.23.221.1/24' },
  };
  const incus = (async (_method: string, path: string) => {
    const name = path.split('/').pop()!;
    return networks[name] ? { type: 'sync', metadata: { config: networks[name] } } : { type: 'error', status_code: 404, error: 'not found' };
  }) as never;
  const nic = (network: string) => ({ eth0: { type: 'nic', name: 'eth0', network }, lan0: lanNicDevice('10:66:6a:00:00:01') });
  assert.deepEqual(await appNetworkDns(nic('yeapp4'), incus), DNS);
  assert.deepEqual(await appNetworkDns(nic('yeapp5'), incus), { nameserver: '10.76.0.65', domain: 'incus' });
  assert.equal(await appNetworkDns(nic('incusbr0'), incus), null);
  assert.equal(await appNetworkDns({ root: { type: 'disk', path: '/' } }, incus), null);
  await assert.rejects(appNetworkDns(nic('gone'), incus), /could not be read/);
});

test('the keeper gives every app on the home network the hook, takes it from one that left, and leaves the rest', async () => {
  const lan0 = lanNicDevice('10:66:6a:00:00:01');
  const eth0 = { type: 'nic', name: 'eth0', network: 'yeapp4' };
  const stale = lanDnsHook({ nameserver: '10.76.0.1', domain: 'youeye' });
  const instances = [
    { name: 'homeassistant', config: { 'user.youeye.app_id': 'homeassistant' }, expanded_devices: { eth0, lan0 } },
    { name: 'scrypted', config: { 'user.youeye.app_id': 'scrypted', 'raw.lxc': `${stale}\n` }, expanded_devices: { eth0, lan0 } },
    { name: 'mosquitto', config: { 'user.youeye.app_id': 'mosquitto', 'raw.lxc': `lxc.init.cmd = x\n${stale}\n` }, expanded_devices: { eth0 } },
    { name: 'done', config: { 'user.youeye.app_id': 'done', 'raw.lxc': `${lanDnsHook(DNS)}\n` }, expanded_devices: { eth0, lan0 } },
    { name: 'held', config: { 'user.youeye.app_id': 'held' }, expanded_devices: { eth0, lan0 } },
    { name: 'plain', config: { 'user.youeye.app_id': 'plain' }, expanded_devices: { eth0 } },
    { name: 'lost', config: { 'user.youeye.app_id': 'lost' }, expanded_devices: { eth0: { ...eth0, network: 'gone' }, lan0 } },
    { name: 'youeye-caddy', config: {}, expanded_devices: { eth0, lan0 } },
  ];
  const patches: Array<[string, unknown]> = [];
  const logs: string[] = [];
  const keeper = createLanDnsKeeper({
    incus: (async (method: string, path: string, body?: unknown) => {
      if (method === 'PATCH') { patches.push([path, body]); return { type: 'sync' }; }
      if (path === '/1.0/instances?recursion=1') return { type: 'sync', metadata: instances };
      if (path === '/1.0/networks/yeapp4') return { type: 'sync', metadata: { config: APP_NETWORK } };
      return { type: 'error', status_code: 404, error: 'not found' };
    }) as never,
    log: (message) => { logs.push(message); },
    busy: (appId) => appId === 'held',
  });
  assert.equal(await keeper.check(), 3);
  assert.deepEqual(patches, [
    ['/1.0/instances/homeassistant', { config: { 'raw.lxc': `${lanDnsHook(DNS)}\n` } }],
    ['/1.0/instances/scrypted', { config: { 'raw.lxc': `${lanDnsHook(DNS)}\n` } }],
    ['/1.0/instances/mosquitto', { config: { 'raw.lxc': 'lxc.init.cmd = x\n' } }],
  ]);
  assert.ok(logs.some((line) => line === "homeassistant: lists only its app network's DNS server (10.76.0.33) from its next start"));
  assert.ok(logs.some((line) => /^mosquitto: left the home network/.test(line)));
  assert.ok(logs.some((line) => /^lost: its app network could not be read/.test(line)));
  // An unreadable network is said once.
  await keeper.check();
  assert.equal(logs.filter((line) => line.startsWith('lost:')).length, 1);
});
