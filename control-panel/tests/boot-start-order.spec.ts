// Apps start fast and in order after a reboot: no DHCPv6 wait at an OCI container's start (incus/nic-ipv6.ts, written
// only on Incus 7.0.2 and after a System update has committed), and start priorities by role (apps/autostart-order.ts).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  devicesWithNicIpv6,
  incusAcceptsNicIpv6None,
  isOciInstance,
  nicIpv6Gate,
  NETWORKS_TTL_MS,
  resetNicIpv6Gate,
  withNicIpv6,
  type NicIpv6Gate,
  type NicIpv6GateDependencies,
} from '../src/lib/incus/nic-ipv6';
import { planCaddyAppNIC } from '../src/lib/incus/app-network-caddy-nic';
import * as nicIpv6 from '../src/lib/incus/nic-ipv6';
import { autostartPending, waitForAutostartSettled } from '../src/lib/incus/readiness';
import {
  AUTOSTART_PRIORITY_KEY,
  appAutostartPriority,
  autostartPriorityConfig,
  platformAutostartPriority,
  reconcileAutostartOrder,
  wantedAutostartPriorities,
} from '../src/lib/apps/autostart-order';
import type { ContainerMeta } from '../src/lib/market/types';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const open: NicIpv6Gate = { allowed: true, noIpv6Networks: new Set(['incusbr0', 'yeapp1']) };
const closed: NicIpv6Gate = { allowed: false, noIpv6Networks: new Set() };

test('only Incus 7.0.2 and later accept ipv6.address=none without IPv6 filtering', () => {
  for (const version of ['7.0.2', '7.0.3', '7.1', '7.1.0', '8.0', '7.0.2-1']) assert.equal(incusAcceptsNicIpv6None(version), true, version);
  for (const version of ['7.0.1', '7.0', '7.0.0', '6.0.4', '6.18', '', undefined, 'unknown']) {
    assert.equal(incusAcceptsNicIpv6None(version), false, String(version));
  }
});

function gateDependencies(fields: Partial<NicIpv6GateDependencies> & { clock?: { now: number } } = {}) {
  const lines: string[] = [];
  const calls = { version: 0, update: 0, networks: 0 };
  const clock = fields.clock ?? { now: 0 };
  const dependencies: NicIpv6GateDependencies = {
    serverVersion: async () => { calls.version++; return '7.0.2'; },
    coreUpdateUnfinished: async () => { calls.update++; return false; },
    noIpv6Networks: async () => { calls.networks++; return new Set(['incusbr0', 'yeapp1']); },
    now: () => clock.now,
    log: line => lines.push(line),
    ...fields,
  };
  return { dependencies, lines, calls, clock };
}

test('the gate opens on Incus 7.0.2 with no unfinished System update, and only then reads the networks', async () => {
  resetNicIpv6Gate();
  const { dependencies, lines, calls } = gateDependencies();
  const gate = await nicIpv6Gate({}, dependencies);
  assert.equal(gate.allowed, true);
  assert.deepEqual([...gate.noIpv6Networks].sort(), ['incusbr0', 'yeapp1']);
  assert.equal(calls.networks, 1);
  assert.match(lines.join('\n'), /no DHCPv6 from now on/);
});

test('the gate stays closed on Incus 7.0.1, during an unfinished System update, and when either cannot be read', async () => {
  for (const fields of [
    { serverVersion: async () => '7.0.1' },
    { coreUpdateUnfinished: async () => true },
    { coreUpdateUnfinished: async () => { throw new Error('Spine unreachable'); } },
    { serverVersion: async () => { throw new Error('Incus not ready'); } },
    { noIpv6Networks: async () => { throw new Error('networks unreadable'); } },
  ] as Array<Partial<NicIpv6GateDependencies>>) {
    resetNicIpv6Gate();
    const { dependencies, lines } = gateDependencies(fields);
    const gate = await nicIpv6Gate({}, dependencies);
    assert.equal(gate.allowed, false);
    assert.equal(gate.noIpv6Networks.size, 0);
    assert.match(lines.join('\n'), /left as it is/);
  }
});

test('the gate\'s answer is reused for 30 s, asked again after or on refresh, and its change is logged once', async () => {
  resetNicIpv6Gate();
  let unfinished = true;
  const { dependencies, lines, calls, clock } = gateDependencies({ coreUpdateUnfinished: async () => unfinished });
  assert.equal((await nicIpv6Gate({}, dependencies)).allowed, false);
  unfinished = false; // the update commits
  clock.now = 10_000;
  assert.equal((await nicIpv6Gate({}, dependencies)).allowed, false, 'cached');
  assert.equal(calls.version, 1);
  clock.now = 31_000;
  assert.equal((await nicIpv6Gate({}, dependencies)).allowed, true);
  clock.now = 40_000;
  assert.equal((await nicIpv6Gate({ refresh: true }, dependencies)).allowed, true);
  assert.equal(calls.version, 3);
  assert.equal(lines.length, 2, 'closed once, then open once');
  resetNicIpv6Gate();
});

test('a NIC gets ipv6.address=none only on an OCI container, on a bridge without IPv6, when the gate is open', () => {
  const eth0 = { type: 'nic', network: 'yeapp1', name: 'eth0' };
  assert.equal(withNicIpv6(eth0, undefined, open, true)['ipv6.address'], 'none');
  assert.equal(withNicIpv6(eth0, undefined, open, false)['ipv6.address'], undefined, 'system container');
  assert.equal(withNicIpv6(eth0, undefined, closed, true)['ipv6.address'], undefined, 'gate closed');
  assert.equal(withNicIpv6({ ...eth0, network: 'yeapp9' }, undefined, open, true)['ipv6.address'], undefined, 'bridge with IPv6');
  assert.equal(withNicIpv6({ type: 'nic', network: 'yelan', name: 'lan0' }, undefined, open, true)['ipv6.address'], undefined,
    'the home network');
  assert.equal(withNicIpv6({ ...eth0, nictype: 'macvlan' }, undefined, open, true)['ipv6.address'], undefined);
  // The key a NIC has stays, whatever the gate says (never removed, never rewritten).
  assert.equal(withNicIpv6(eth0, { ...eth0, 'ipv6.address': 'none' }, closed, true)['ipv6.address'], 'none');
  assert.equal(withNicIpv6(eth0, { ...eth0, 'ipv6.address': 'fd00::5' }, open, true)['ipv6.address'], 'fd00::5');
  // Other devices of a map are left as they are.
  const devices = devicesWithNicIpv6({ eth0, root: { type: 'disk', path: '/', pool: 'default' } }, undefined, open, true);
  assert.deepEqual(devices.root, { type: 'disk', path: '/', pool: 'default' });
  assert.equal(devices.eth0['ipv6.address'], 'none');
  assert.equal(isOciInstance({ config: { 'volatile.container.oci': 'true' } }), true);
  assert.equal(isOciInstance({ config: {} }), false);
});

test('Caddy\'s app NIC policy carries the key exactly: added when allowed, kept when closed, so the comparison holds', () => {
  const allowed = planCaddyAppNIC('memos', 'yeapp1', {}, { gate: open, oci: true }).device;
  assert.equal(allowed['ipv6.address'], 'none');
  const name = allowed.name;
  const kept = planCaddyAppNIC('memos', 'yeapp1', { 'net-memos': { ...allowed } }, { gate: closed, oci: true }).device;
  assert.deepEqual(kept, allowed, 'an unfinished update does not rewrite the key away');
  const before = planCaddyAppNIC('memos', 'yeapp1', { 'net-memos': { type: 'nic', network: 'yeapp1', name } }, { gate: closed, oci: true }).device;
  assert.equal(before['ipv6.address'], undefined, 'and does not add it');
  assert.equal(planCaddyAppNIC('memos', 'yeapp1', {}).device['ipv6.address'], undefined);
});

// ─── The platform OCI containers' eth0 (static-ips.ts) ────────────────────

function loadStaticIps(gate: NicIpv6Gate, instances: Record<string, any>) {
  const writes: Array<{ route: string; body: any }> = [];
  const request = async (method: string, route: string, body?: any) => {
    if (route === '/1.0/networks/incusbr0') return { type: 'sync', metadata: { config: { 'ipv4.address': '10.0.3.1/24' } } };
    const name = route.split('/')[3];
    if (method === 'GET') return instances[name] ? { type: 'sync', metadata: structuredClone(instances[name]) } : { type: 'error', error_code: 404 };
    writes.push({ route, body });
    if (instances[name] && body.devices) instances[name].devices = { ...instances[name].devices, ...structuredClone(body.devices) };
    return { type: 'sync' };
  };
  const exports: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(root, 'src/lib/incus/static-ips.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, {
    exports, console: { log() {}, warn() {} },
    require: (id: string) => ({
      './server': { incusRequest: request },
      './ipv4': { isUsableIPv4: () => true },
      './nic-ipv6': { ...nicIpv6, nicIpv6Gate: async () => gate },
    } as Record<string, unknown>)[id] ?? {},
  });
  return { exports, writes };
}

const platform = () => ({
  'youeye-postgres': { config: { 'volatile.container.oci': 'true' }, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': '10.0.3.10' } } },
  'youeye-caddy': { config: { 'volatile.container.oci': 'true' }, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': '10.0.3.13' } } },
  // Pi-hole not started yet since it was created: Incus has not marked it OCI, so it waits for the next pass.
  'youeye-pihole': { config: {}, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': '10.0.3.14' } } },
  'youeye-ui': { config: {}, devices: { eth0: { type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': '10.0.3.15' } } },
});

test('the pass gives the platform OCI containers\' eth0 ipv6.address=none once allowed, and writes nothing again', async () => {
  const instances = platform();
  const { exports, writes } = loadStaticIps(open, instances);
  assert.deepEqual([...await exports.reconcilePlatformNicIpv6()], ['youeye-postgres', 'youeye-caddy']);
  assert.equal(instances['youeye-postgres'].devices.eth0['ipv6.address'], 'none');
  assert.equal(instances['youeye-postgres'].devices.eth0['ipv4.address'], '10.0.3.10', 'eth0 otherwise as it was');
  assert.equal((instances['youeye-pihole'].devices.eth0 as Record<string, string>)['ipv6.address'], undefined);
  assert.equal((instances['youeye-ui'].devices.eth0 as Record<string, string>)['ipv6.address'], undefined, 'never a system container');
  const count = writes.length;
  assert.deepEqual([...await exports.reconcilePlatformNicIpv6()], []);
  assert.equal(writes.length, count);
});

test('the platform pass writes nothing while the gate is closed', async () => {
  const instances = platform();
  const { exports, writes } = loadStaticIps(closed, instances);
  assert.deepEqual([...await exports.reconcilePlatformNicIpv6()], []);
  assert.equal(writes.length, 0);
});

test('a redeployed platform OCI container\'s static eth0 keeps the key it had, and gets it only when allowed', async () => {
  const withKey = platform();
  (withKey['youeye-caddy'].devices.eth0 as Record<string, string>)['ipv6.address'] = 'none';
  const closedRun = loadStaticIps(closed, withKey);
  await closedRun.exports.applyStaticIP('youeye-caddy', { oci: true });
  assert.equal(closedRun.writes[0].body.devices.eth0['ipv6.address'], 'none', 'kept during an update');

  const fresh = platform();
  const openRun = loadStaticIps(open, fresh);
  await openRun.exports.applyStaticIP('youeye-postgres', { oci: true });
  assert.equal(openRun.writes[0].body.devices.eth0['ipv6.address'], 'none');
  const system = loadStaticIps(open, platform());
  await system.exports.applyStaticIP('youeye-ui');
  assert.equal(system.writes[0].body.devices.eth0['ipv6.address'], undefined, 'a system container has no DHCP client to stop');
});

// ─── Start priorities (apps/autostart-order.ts) ───────────────────────────

const immich: ContainerMeta[] = [
  { name: 'main', containerName: 'app-immich-main', type: 'oci', primary: true },
  { name: 'postgres', containerName: 'app-immich-postgres', type: 'oci', role: 'database' },
  { name: 'redis', containerName: 'app-immich-redis', type: 'oci' },
  { name: 'machine-learning', containerName: 'app-immich-machine-learning', type: 'oci' },
  { name: 'worker', containerName: 'app-immich-worker', type: 'oci' },
];

test('start priorities by role: databases and caches none, the shared PostgreSQL first, then the platform, sidecars, workers, apps', () => {
  assert.equal(platformAutostartPriority('youeye-postgres'), 100);
  for (const name of ['youeye-ui', 'youeye-pointer', 'youeye-caddy']) assert.equal(platformAutostartPriority(name), 90);
  // Spine starts these itself after Incus is ready.
  assert.equal(platformAutostartPriority('youeye-control'), null);
  assert.equal(platformAutostartPriority('youeye-pihole'), null);
  assert.deepEqual(['database', 'cache', 'sidecar', 'worker', 'app'].map(role => appAutostartPriority(role as never)), [null, null, 30, 20, 10]);
  assert.deepEqual(autostartPriorityConfig(10), { [AUTOSTART_PRIORITY_KEY]: '10' });
  assert.deepEqual(autostartPriorityConfig(null), {});
  const wanted = wantedAutostartPriorities([{ containers: immich },
    { containers: [{ name: 'memos', containerName: 'app-memos', type: 'oci' }] }]);
  assert.equal(wanted.get('app-immich-main'), 10);
  assert.equal(wanted.get('app-immich-postgres'), undefined, 'started with the first group');
  assert.equal(wanted.get('app-immich-redis'), undefined);
  assert.equal(wanted.get('app-immich-machine-learning'), 30);
  assert.equal(wanted.get('app-immich-worker'), 20);
  assert.equal(wanted.get('app-memos'), 10);
  assert.equal(wanted.get('youeye-postgres'), 100);
  // The order Incus starts them in: unprioritised first, then highest first, so every database before its users.
  assert.ok(wanted.get('youeye-postgres')! > wanted.get('app-memos')!);
});

test('the start-up pass writes a missing or different priority once, and leaves the rest alone', async () => {
  const written: string[] = [];
  const io = {
    instances: async () => [
      { name: 'youeye-postgres', config: {} },
      { name: 'youeye-ui', config: { [AUTOSTART_PRIORITY_KEY]: '90' } },
      { name: 'youeye-control', config: {} },
      { name: 'app-immich-main', config: { [AUTOSTART_PRIORITY_KEY]: '5' } },
      { name: 'app-immich-postgres', config: {} },
      { name: 'app-immich-worker', config: null },
      { name: 'app-other', config: {} },
    ],
    apps: async () => [{ containers: immich }],
    setPriority: async (name: string, priority: string) => {
      if (name === 'app-immich-worker') throw new Error('Incus busy');
      written.push(`${name}=${priority}`);
    },
    log: () => {},
  };
  assert.deepEqual(await reconcileAutostartOrder(io), ['app-immich-main', 'youeye-postgres']);
  assert.deepEqual(written, ['app-immich-main=10', 'youeye-postgres=100']);
});

test('the deployers write the priority at create, and the engine passes each app container\'s role', () => {
  const oci = readFileSync(path.join(root, 'src/lib/infrastructure/oci-deployer.ts'), 'utf8');
  assert.match(oci, /autostartPriorityConfig\(manifest\.autostartPriority \?\? platformAutostartPriority\(manifest\.containerName\)\)/);
  const lxd = readFileSync(path.join(root, 'src/lib/infrastructure/lxd-deployer.ts'), 'utf8');
  assert.equal(lxd.match(/autostartPriorityConfig\(spec\.autostartPriority \?\? platformAutostartPriority\(spec\.containerName\)\)/g)?.length, 2);
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  assert.match(engine, /appAutostartPriority\(containerRole\(describeContainers\(manifest\), containerName\)\)/);
  assert.match(engine, /ociManifest\.autostartPriority = autostartPriority/);
  // An OCI app container gets the NIC without DHCPv6 at create; a native one the plain NIC.
  assert.match(engine, /deployOCIContainer\(ociManifest, '', \{ \.\.\.ociAppNIC,/);
  assert.match(engine, /deployMarketLXDContainer\(lxdSpec, stagedArtifact, appNIC, owner\)/);
  // A job's container is OCI too, at install and at each update.
  assert.match(engine, /storageVolumes, nic: ociAppNIC \?\? \{\}, dataCameBack/);
  const updater = readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8');
  assert.match(updater, /ipv6\.devicesWithNicIpv6\(await network\.buildAppNIC\(appId\), undefined, await ipv6\.nicIpv6Gate\(\{ refresh: true \}\), true\)/);
});

test('the watchdog\'s first pass runs right after the start-up reconciliation, not 60-90 s later', () => {
  const monitor = readFileSync(path.join(root, 'src/lib/health/monitor.ts'), 'utf8');
  assert.match(monitor, /export async function runWatchdogPassNow\(\): Promise<void> \{\n  if \(isChecking\) return;/);
  const startup = readFileSync(path.join(root, 'src/lib/incus/startup-reconciliation.ts'), 'utf8');
  // Only once Incus's autostart is done, and in the background.
  assert.match(startup, /const autostart = await waitForAutostartSettled\(\);[\s\S]{0,300}await \(await import\('@\/lib\/health\/monitor'\)\)\.runWatchdogPassNow\(\);/);
  assert.equal(startup.match(/void watchdogPass\(\);/g)?.length, 2);
});

test('autostart pending: Stopped containers Incus will still start (autostart true, or unset and running at shutdown)', () => {
  const pending = autostartPending([
    { name: 'app-memos', status: 'Stopped', config: { 'boot.autostart': 'true', 'boot.autostart.priority': '10' } },
    { name: 'app-immich-postgres', status: 'Stopped', config: { 'volatile.last_state.power': 'RUNNING' } },
    { name: 'youeye-control', status: 'Running', config: { 'boot.autostart': 'true' } },
    // Pi-hole (Spine starts it), an app the owner stopped, one that was stopped at shutdown: never autostarted.
    { name: 'youeye-pihole', status: 'Stopped', config: { 'boot.autostart': 'false' } },
    { name: 'app-paused', status: 'Stopped', config: { 'boot.autostart': 'false', 'volatile.last_state.power': 'RUNNING' } },
    { name: 'app-off', status: 'Stopped', config: { 'volatile.last_state.power': 'STOPPED' } },
  ]);
  assert.deepEqual(pending, ['app-immich-postgres', 'app-memos']);
});

function autostartClock(lists: Array<Array<{ name: string; status: string; config: Record<string, string> }>>) {
  let now = 0;
  let index = 0;
  return {
    instances: async () => lists[Math.min(index++, lists.length - 1)],
    now: () => now,
    sleep: async (ms: number) => { now += ms; },
    reads: () => index,
  };
}
const stopped = (name: string) => ({ name, status: 'Stopped', config: { 'boot.autostart': 'true' } });

test('the first watchdog pass waits until Incus has started what it autostarts', async () => {
  const clock = autostartClock([[stopped('app-memos'), stopped('app-miniflux')], [stopped('app-miniflux')], []]);
  assert.deepEqual(await waitForAutostartSettled({ pollMs: 2_000 }, clock), { settled: true, pending: [] });
  assert.equal(clock.reads(), 3);
  // Nothing pending (a Control Panel restart on a running box): no wait at all.
  const idle = autostartClock([[]]);
  assert.deepEqual(await waitForAutostartSettled({}, idle), { settled: true, pending: [] });
  assert.equal(idle.now(), 0);
});

test('a container that never comes up at boot ends the wait once nothing moves, and is named', async () => {
  const crashed = autostartClock([[stopped('app-broken')]]);
  assert.deepEqual(await waitForAutostartSettled({ pollMs: 2_000, stallMs: 30_000 }, crashed), { settled: false, pending: ['app-broken'] });
  assert.equal(crashed.now(), 30_000);
  // Progress keeps it waiting, but never past maxMs.
  const slow = autostartClock(Array.from({ length: 200 }, (_, i) => Array.from({ length: 200 - i }, (_, j) => stopped(`app-${j}`))));
  const result = await waitForAutostartSettled({ pollMs: 2_000, stallMs: 30_000, maxMs: 60_000 }, slow);
  assert.equal(result.settled, false);
  assert.equal(slow.now(), 60_000);
});

test('the networks without IPv6 are read again only after NETWORKS_TTL_MS, on refresh, or when the gate opens again', async () => {
  resetNicIpv6Gate();
  let unfinished = false;
  const { dependencies, calls, clock } = gateDependencies({ coreUpdateUnfinished: async () => unfinished });
  await nicIpv6Gate({}, dependencies);
  for (let at = 31_000; at < NETWORKS_TTL_MS; at += 31_000) {
    clock.now = at;
    const gate = await nicIpv6Gate({}, dependencies);
    assert.deepEqual([...gate.noIpv6Networks].sort(), ['incusbr0', 'yeapp1']);
  }
  assert.ok(calls.version > 10, 'the gate itself is still asked every 30 s');
  assert.equal(calls.networks, 1, 'the networks once in 10 minutes');
  clock.now = NETWORKS_TTL_MS + 31_000;
  await nicIpv6Gate({}, dependencies);
  assert.equal(calls.networks, 2);
  clock.now += 1_000;
  await nicIpv6Gate({ refresh: true }, dependencies);
  assert.equal(calls.networks, 3, 'an install asks again');
  unfinished = true;
  clock.now += 31_000;
  assert.equal((await nicIpv6Gate({}, dependencies)).allowed, false);
  unfinished = false;
  clock.now += 31_000;
  assert.equal((await nicIpv6Gate({}, dependencies)).allowed, true);
  assert.equal(calls.networks, 4, 'a gate that opens again reads them again');
  resetNicIpv6Gate();
});

test('a slow older read of the networks never replaces the newer answer an install read meanwhile', async () => {
  resetNicIpv6Gate();
  const answers: Array<(networks: Set<string>) => void> = [];
  const { dependencies, calls, clock } = gateDependencies({
    noIpv6Networks: () => { calls.networks++; return new Promise((resolve) => { answers.push(resolve); }); },
  });
  const slow = nicIpv6Gate({}, dependencies);
  clock.now = 1_000;
  const install = nicIpv6Gate({ refresh: true }, dependencies);
  for (let i = 0; i < 20 && answers.length < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  answers[1](new Set(['incusbr0', 'yeapp1', 'yeapp2']));
  assert.deepEqual([...(await install).noIpv6Networks].sort(), ['incusbr0', 'yeapp1', 'yeapp2']);
  answers[0](new Set(['incusbr0', 'yeapp1']));
  assert.deepEqual([...(await slow).noIpv6Networks].sort(), ['incusbr0', 'yeapp1'], 'the old read still answers its own gate');
  clock.now = 40_000;
  const later = await nicIpv6Gate({}, dependencies);
  assert.equal(calls.networks, 2, 'kept, not read again');
  assert.deepEqual([...later.noIpv6Networks].sort(), ['incusbr0', 'yeapp1', 'yeapp2'], 'the install\'s answer is the one kept');
  resetNicIpv6Gate();
});
