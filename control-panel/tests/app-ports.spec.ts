import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  applyAppPorts, applyContainerPorts, changeAppPorts, checkPortChoices, installPortRefusal, keepPortsOnBoxAddress,
  parsePortChange, parsePortRecords, planAppPorts, portsStatus, PortChoiceError, PortSettingsError, PortTakenError,
  updatedAppPorts, withConnect, withPortReservation, type PortChange, type PortDeviceDeps, type PortSettingsDeps, type RegistryDeps,
} from '../src/lib/market/app-ports';
import { installPortChoices, keptOwnerPorts, keptPortChoices, type KeptPort } from '../src/lib/market/port-choices';
import { FrozenAppSchema } from '../src/lib/market/app-format/schema';
import { isReservedHostPort, reservedHostPortReason } from '../src/lib/market/app-format/reserved-ports';
import type { AppManifest, AppPortRecord, ContainerSpec, InstallMetadata, PortSpec } from '../src/lib/market/types';

// Host ports for apps: the reserved list, the install plan, the Incus devices, updates, the Ports section and the
// box's address changing.

const port = (name: string, protocol: PortSpec['protocol'], containerPort: number, host: number, flexible = false): PortSpec =>
  ({ name, protocol, containerPort, host, flexible });

const manifest = (id: string, name: string, main: PortSpec[], sidecar?: PortSpec[]): AppManifest => ({
  metadata: { id, name },
  containers: [
    { name: 'main', type: 'oci', image: 'example/app:1', primary: true, ports: main } as ContainerSpec,
    ...(sidecar ? [{ name: 'broker', type: 'oci', image: 'example/broker:1', ports: sidecar } as ContainerSpec] : []),
  ],
}) as unknown as AppManifest;

const record = (name: string, host: number, changes: Partial<AppPortRecord> = {}): AppPortRecord =>
  ({ name, container: 'main', protocol: 'tcp', containerPort: host, host, source: 'manifest', ...changes });

const installed = (appId: string, ports: AppPortRecord[], changes: Partial<InstallMetadata> = {}): InstallMetadata => ({
  appId,
  containers: [{ name: 'main', containerName: `app-${appId}` }, { name: 'broker', containerName: `app-${appId}-broker` }],
  subdomain: appId, domain: 'example.test',
  ...(ports.length ? { ports } : {}),
  ...changes,
}) as unknown as InstallMetadata;

function registry(apps: InstallMetadata[]): RegistryDeps {
  return {
    installedApps: async () => apps,
    appName: async (appId) => ({ mosquitto: 'Mosquitto', mumble: 'Mumble' } as Record<string, string>)[appId] ?? appId,
  };
}

test('the reserved list: below 1024, the box services and the doorways; plain reasons', () => {
  for (const reserved of [22, 80, 443, 1023, 3000, 3003, 3004, 3702, 5353, 5357, 5432, 8443, 47080, 47443, 0, 65536, 1.5]) {
    assert.equal(isReservedHostPort(reserved), true, String(reserved));
  }
  for (const free of [1024, 1883, 3005, 8080, 25565, 64738, 65535]) assert.equal(isReservedHostPort(free), false, String(free));
  assert.equal(reservedHostPortReason(80), 'ports below 1024 are kept for the box itself');
  assert.equal(reservedHostPortReason(5432), "port 5432 is kept for the box's own services");
  assert.equal(reservedHostPortReason(1883), null);
});

test('an install opens every declared port on its own number, sidecars included', async () => {
  const plan = await planAppPorts(manifest('home', 'Home', [port('web-extra', 'tcp', 8123, 18123)], [port('mqtt', 'tcp', 1883, 1883)]),
    {}, registry([]), { reserve: false });
  assert.deepEqual(plan.ports, [
    record('web-extra', 18123, { containerPort: 8123 }),
    record('mqtt', 1883, { container: 'broker' }),
  ]);
  assert.deepEqual(plan.warnings, []);
});

test('a fixed port another app holds is refused naming it; a flexible one moves to the next free port', async () => {
  const apps = [installed('mosquitto', [record('mqtt', 1883)]), installed('game', [record('game', 25566, { protocol: 'both' })])];
  await assert.rejects(planAppPorts(manifest('z2m', 'Zigbee2MQTT', [port('mqtt', 'tcp', 1883, 1883)]), {}, registry(apps), { reserve: false }),
    (error: unknown) => {
      assert.ok(error instanceof PortTakenError);
      assert.equal(error.code, 'port-taken');
      assert.equal(error.port, 1883);
      assert.deepEqual(error.holder, { appId: 'mosquitto', name: 'Mosquitto' });
      assert.match(error.message, /^Port 1883 is used by Mosquitto\. .*--port mqtt=<number>.*--port mqtt=closed/);
      return true;
    });
  // Flexible: 25565 is free, 25566 is held (both protocols), so a flexible 25565 stays and one wanting 25566 moves to 25567.
  const moved = await planAppPorts(manifest('mc', 'Game', [port('game', 'tcp', 25565, 25566, true)]), {}, registry(apps), { reserve: false });
  assert.equal(moved.ports[0].host, 25567);
  // UDP on a port another app holds only for TCP is free.
  const udp = await planAppPorts(manifest('x', 'X', [port('mqtt-udp', 'udp', 1883, 1883)]), {}, registry(apps), { reserve: false });
  assert.equal(udp.ports[0].host, 1883);
});

test('the owner gives another number or closes a port; bad choices are refused', async () => {
  const apps = [installed('mosquitto', [record('mqtt', 1883)])];
  const app = manifest('z2m', 'Zigbee2MQTT', [port('mqtt', 'tcp', 1883, 1883), port('ws', 'tcp', 9001, 9001)]);
  const plan = await planAppPorts(app, { ports: { mqtt: 1884, ws: 'closed' } }, registry(apps), { reserve: false });
  assert.deepEqual(plan.ports, [record('mqtt', 1884, { containerPort: 1883 })]);
  await assert.rejects(planAppPorts(app, { ports: { mqtt: 80 } }, registry(apps)), (error: unknown) =>
    error instanceof PortChoiceError && error.code === 'port-reserved' && /^Ports below 1024 are kept for the box itself \(mqtt\)$/.test(error.message));
  await assert.rejects(planAppPorts(app, { ports: { voice: 2000 } as Record<string, number> }, registry(apps)), /This app has no port "voice"/);
  // A number the app's other port takes by default is the app's own clash, not another app's.
  await assert.rejects(planAppPorts(app, { ports: { mqtt: 9001 } }, registry([])), /Two ports of the app cannot use the same port/);
  assert.throws(() => checkPortChoices({ mqtt: 2000, ws: 2000 }, [{ name: 'mqtt' }, { name: 'ws' }]), /same port/);
  assert.throws(() => checkPortChoices([1883], [{ name: 'mqtt' }]), /Invalid port choice/);
  assert.throws(() => checkPortChoices({ mqtt: 'open' }, [{ name: 'mqtt' }]), /whole number/);
});

test('an install request with a taken port is refused before anything is created: 409 naming the holder', async () => {
  const apps = [installed('mosquitto', [record('mqtt', 1883)])];
  const app = manifest('z2m', 'Zigbee2MQTT', [port('mqtt', 'tcp', 1883, 1883)]);
  const taken = await installPortRefusal(app, undefined, registry(apps));
  assert.equal(taken?.status, 409);
  assert.equal(taken?.body.code, 'port-taken');
  assert.deepEqual(taken?.body.holder, { appId: 'mosquitto', name: 'Mosquitto' });
  assert.equal((await installPortRefusal(app, { mqtt: 47443 }, registry(apps)))?.status, 409);
  assert.equal((await installPortRefusal(app, { mqtt: 'x' }, registry(apps)))?.status, 400);
  assert.equal((await installPortRefusal(app, ['mqtt'], registry(apps)))?.status, 400);
  assert.equal(await installPortRefusal(app, { mqtt: 1884 }, registry(apps)), null);
  assert.equal(await installPortRefusal(app, { mqtt: 'closed' }, registry(apps)), null);
});

test('two installs at once cannot both take a port: the first one reserves it until it ends', async () => {
  const app = (id: string) => manifest(id, id, [port('mqtt', 'tcp', 1883, 1883)]);
  let release!: () => void;
  const first = withPortReservation('first', async () => {
    const plan = await planAppPorts(app('first'), {}, registry([]));
    assert.equal(plan.ports[0].host, 1883);
    await new Promise<void>((resolve) => { release = resolve; });
  });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(withPortReservation('second', () => planAppPorts(app('second'), {}, registry([]))),
    (error: unknown) => error instanceof PortTakenError && error.holder.appId === 'first');
  release();
  await first;
  // The reservation went with the first install (its record would hold the port from now on).
  const later = await withPortReservation('second', () => planAppPorts(app('second'), {}, registry([])));
  assert.equal(later.ports[0].host, 1883);
});

test('a restore opens the backup\'s ports again; one another app took meanwhile stays closed with a warning', async () => {
  const apps = [installed('mosquitto', [record('mqtt', 1883)])];
  const app = manifest('z2m', 'Zigbee2MQTT', [port('mqtt', 'tcp', 1883, 1883), port('ws', 'tcp', 9001, 9001)]);
  const plan = await planAppPorts(app, { restoredPorts: [record('mqtt', 1883), record('ws', 9002, { containerPort: 9001 }),
    record('extra', 7000, { source: 'owner' }), record('gone', 7001, { container: 'removed' })] }, registry(apps), { reserve: false });
  assert.deepEqual(plan.ports.map((item) => [item.name, item.host]), [['ws', 9002], ['extra', 7000]]);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /Port 1883 \(mqtt\) of Zigbee2MQTT is used by Mosquitto now: it stays closed/);
  // A backup with no open port opens none (not the manifest's defaults).
  assert.deepEqual((await planAppPorts(app, { restoredPorts: [] }, registry([]), { reserve: false })).ports, []);
});

test('a reinstall from kept data opens the kept ports and the owner\'s; a choice wins; one taken now stays closed', async () => {
  const apps = [installed('mosquitto', [record('mqtt', 1883), record('extra', 9100)])];
  const app = manifest('z2m', 'Zigbee2MQTT', [port('mqtt', 'tcp', 1883, 1883), port('ws', 'tcp', 9001, 9001)]);
  const kept = [record('mqtt', 1884, { containerPort: 1883 }), record('udp-5683', 5683, { protocol: 'udp', source: 'owner' }),
    record('busy', 9100, { source: 'owner' }), record('gone', 7001, { container: 'removed', source: 'owner' })];
  const plan = await planAppPorts(app, { keptPorts: kept }, registry(apps), { reserve: false });
  // mqtt on its kept number; ws was closed when the app was removed and stays closed; the owner's free port opens.
  assert.deepEqual(plan.ports, [record('mqtt', 1884, { containerPort: 1883 }), record('udp-5683', 5683, { protocol: 'udp', source: 'owner' })]);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /^Port 9100 \(busy\), open before Zigbee2MQTT was removed, is used by Mosquitto now: it stays closed\./);
  // The owner's choice in the dialog (or --port) wins over the kept record, both ways.
  const chosen = await planAppPorts(app, { keptPorts: kept, ports: { mqtt: 'closed', ws: 9005 } }, registry(apps), { reserve: false });
  assert.deepEqual(chosen.ports.map((item) => [item.name, item.host]), [['ws', 9005], ['udp-5683', 5683]]);
  // A kept fixed port another app took meanwhile: a warning, not a refusal (the route lets the install go on).
  const taken = [record('mqtt', 1883)];
  const later = await planAppPorts(app, { keptPorts: taken }, registry(apps), { reserve: false });
  assert.deepEqual(later.ports, []);
  assert.match(later.warnings[0], /^Port 1883 \(mqtt\), open before Zigbee2MQTT was removed, is used by Mosquitto now/);
  assert.equal(await installPortRefusal(app, undefined, registry(apps), { keptPorts: taken }), null);
  // Without kept data the same install is refused by the holder's name.
  assert.equal((await installPortRefusal(app, undefined, registry(apps)))?.body.code, 'port-taken');
  // A kept record with no open port: the app comes back with every port closed; a web app with owner ports gets them.
  assert.deepEqual((await planAppPorts(app, { keptPorts: [] }, registry([]), { reserve: false })).ports, []);
  const web = manifest('qbittorrent', 'qBittorrent', []);
  assert.deepEqual((await planAppPorts(web, { keptPorts: [record('tcp-6881', 6881, { source: 'owner' })] }, registry([]), { reserve: false })).ports,
    [record('tcp-6881', 6881, { source: 'owner' })]);
});

test('the install dialog starts a kept-data reinstall from the kept ports, and names the owner\'s ports it opens again', () => {
  const app = { ports: [{ name: 'mqtt', container: 'main', protocol: 'tcp' as const, containerPort: 1883, host: 1883 },
    { name: 'ws', container: 'main', protocol: 'tcp' as const, containerPort: 9001, host: 9001 }] };
  const kept: KeptPort[] = [{ name: 'mqtt', container: 'main', protocol: 'tcp', host: 1884, source: 'manifest' },
    { name: 'udp-5683', container: 'main', protocol: 'udp', host: 5683, source: 'owner' }];
  assert.deepEqual(keptPortChoices(app, kept), { mqtt: '1884', ws: 'closed' });
  assert.deepEqual(installPortChoices(keptPortChoices(app, kept)), { mqtt: 1884, ws: 'closed' });
  assert.deepEqual(keptOwnerPorts(app, kept), [kept[1]]);
  assert.deepEqual(keptPortChoices(app, []), { mqtt: 'closed', ws: 'closed' });
  // Turning a port on while taking kept data back sends its number (an unnamed port would stay as it was kept).
  assert.match(source('src/components/market/app-ports.tsx'), /onCheckedChange=\{\(on\) => set\(port\.name, on \? \(explicit \? String\(port\.host\) : undefined\) : 'closed'\)\}/);
  assert.match(source('src/components/market/install-dialog.tsx'), /setPortChoices\(event\.target\.checked \? keptPortChoices\(app, keptPorts\) : \{\}\);/);
  assert.match(source('src/components/market/install-dialog.tsx'), /explicit=\{adoptRetainedData\} \/>/);
});

test('records are checked before they reach Incus: bad names, containers, protocols and reserved ports are dropped', () => {
  assert.deepEqual(parsePortRecords([
    record('ok', 1883),
    record('ok', 1884),
    record('Bad', 1885),
    { ...record('ctr', 1886), container: '../x' },
    { ...record('proto', 1887), protocol: 'sctp' },
    record('low', 80),
    { ...record('owner', 1888), source: 'owner' },
    'junk',
  ]).map((item) => item.name), ['ok', 'owner']);
  assert.deepEqual(parsePortRecords({}), []);
});

/** A fake Incus with instances by name. */
function fakeIncus(instances: Record<string, { devices: Record<string, Record<string, string>>; config?: Record<string, string> }>, address = '10.20.0.5') {
  const puts: string[] = [];
  const deps: PortDeviceDeps = {
    incus: async <T>(method: string, path: string, body?: unknown) => {
      const name = decodeURIComponent(path.split('/').pop()!);
      const instance = instances[name];
      if (!instance) return { type: 'error', error: 'not found' } as never;
      if (method === 'PUT') {
        puts.push(name);
        instance.devices = structuredClone((body as { devices: Record<string, Record<string, string>> }).devices);
        return { type: 'sync' } as never;
      }
      return { type: 'sync', metadata: structuredClone(instance) as unknown as T } as never;
    },
    wait: async () => undefined,
    nicAddress: async () => address,
    boxAddress: () => '192.0.2.10',
  };
  return { deps, puts };
}

const eth0 = { type: 'nic', network: 'app-net', name: 'eth0' };

test('the devices: one NAT proxy per port and protocol on the box address, to the pinned eth0 address', async () => {
  const instances = { 'app-mumble': { devices: { eth0: { ...eth0 }, root: { type: 'disk', path: '/', pool: 'default' } } } };
  const { deps } = fakeIncus(instances);
  assert.equal(await applyContainerPorts('app-mumble', 'main', [record('voice', 64738, { protocol: 'both' })], deps), true);
  assert.deepEqual(instances['app-mumble'].devices, {
    eth0: { ...eth0, 'ipv4.address': '10.20.0.5' },
    root: { type: 'disk', path: '/', pool: 'default' },
    'port-voice-tcp': { type: 'proxy', nat: 'true', bind: 'host', listen: 'tcp:192.0.2.10:64738', connect: 'tcp:10.20.0.5:64738' },
    'port-voice-udp': { type: 'proxy', nat: 'true', bind: 'host', listen: 'udp:192.0.2.10:64738', connect: 'udp:10.20.0.5:64738' },
  });
  // The same again changes nothing; closing removes both devices and keeps the pin and the rest.
  assert.equal(await applyContainerPorts('app-mumble', 'main', [record('voice', 64738, { protocol: 'both' })], deps), false);
  assert.equal(await applyContainerPorts('app-mumble', 'main', [], deps), true);
  assert.deepEqual(Object.keys(instances['app-mumble'].devices).sort(), ['eth0', 'root']);
});

test('a port-* device YouEye did not make is refused; no box address or no app address opens nothing', async () => {
  const foreign = { 'app-x': { devices: { eth0: { ...eth0 }, 'port-mine': { type: 'disk', path: '/x' } } } };
  await assert.rejects(applyContainerPorts('app-x', 'main', [record('voice', 2000)], fakeIncus(foreign).deps), /port-mine that YouEye did not make/);
  const plain = { 'app-x': { devices: { eth0: { ...eth0 } } } };
  const noBox = fakeIncus(plain);
  await assert.rejects(applyContainerPorts('app-x', 'main', [record('voice', 2000)], { ...noBox.deps, boxAddress: () => null }),
    /network address is not known yet/);
  await assert.rejects(applyContainerPorts('app-x', 'main', [record('voice', 2000)], fakeIncus(plain, '').deps), /no address on its app network/);
  assert.equal(noBox.puts.length, 0);
});

test('applyAppPorts sets each container that has ports; "all" also clears the ones that had', async () => {
  const instances = {
    'app-home': { devices: { eth0: { ...eth0 } } },
    'app-home-broker': { devices: { eth0: { ...eth0 }, 'port-old-tcp': { type: 'proxy', nat: 'true', bind: 'host', listen: 'tcp:192.0.2.10:7000', connect: 'tcp:10.20.0.5:7000' } } },
  };
  const { deps, puts } = fakeIncus(instances);
  const meta = installed('home', []);
  await applyAppPorts(meta, [record('extra', 18123)], {}, deps);
  assert.deepEqual(puts, ['app-home']);
  await applyAppPorts(meta, [record('extra', 18123)], { only: 'all' }, deps);
  assert.deepEqual(Object.keys(instances['app-home-broker'].devices), ['eth0']);
});

test('an update keeps open ports, follows the release\'s container port, closes dropped ones and opens no new one', () => {
  const meta = installed('home', [
    record('mqtt', 1883, { container: 'broker' }),
    record('voice', 64738, { protocol: 'both' }),
    record('dropped', 7000),
    record('mine', 7001, { source: 'owner' }),
    record('sidecar-gone', 7002, { container: 'old-sidecar' }),
  ]);
  const release = manifest('home', 'Home', [port('voice', 'tcp', 64739, 64738), port('brand-new', 'tcp', 8000, 8000)], [port('mqtt', 'tcp', 1883, 1883)]);
  assert.deepEqual(updatedAppPorts(meta, release), [
    record('mqtt', 1883, { container: 'broker' }),
    record('voice', 64738, { containerPort: 64739 }),
    record('mine', 7001, { source: 'owner' }),
  ]);
  // A release that drops the sidecar closes its ports, the owner's included.
  const noBroker = manifest('home', 'Home', [port('voice', 'both', 64738, 64738)]);
  assert.deepEqual(updatedAppPorts(installed('home', [record('mqtt', 1883, { container: 'broker' }), record('o', 7003, { container: 'broker', source: 'owner' })]), noBroker), []);
  // A release that declares a port named like one the owner opened: the owner's keeps its number under a new name.
  const named = manifest('home', 'Home', [port('mine', 'tcp', 9000, 9000), port('mine-own', 'tcp', 9001, 9001)]);
  assert.deepEqual(updatedAppPorts(installed('home', [record('mine', 7001, { source: 'owner' })]), named),
    [record('mine-own2', 7001, { source: 'owner' })]);
  // A release that may join the home network takes no ports on its own container; its sidecars keep theirs.
  const lanRelease = { ...manifest('home', 'Home', [], [port('mqtt', 'tcp', 1883, 1883)]), lan: { reason: 'x' } } as unknown as AppManifest;
  assert.deepEqual(updatedAppPorts(installed('home', [record('o', 7004, { source: 'owner' }), record('mqtt', 1883, { container: 'broker' })]), lanRelease),
    [record('mqtt', 1883, { container: 'broker' })]);
});

function settings(meta: InstallMetadata, others: InstallMetadata[] = [], app = manifest(meta.appId, 'Zigbee2MQTT', [port('mqtt', 'tcp', 1883, 1883, true)], [])) {
  const saved: InstallMetadata[] = [];
  const applied: AppPortRecord[][] = [];
  const deps: PortSettingsDeps = {
    ...registry(others),
    readMetadata: async (appId) => (appId === meta.appId ? structuredClone(meta) : null),
    saveMetadata: async (next) => { saved.push(next); Object.assign(meta, structuredClone(next)); if (!next.ports) delete meta.ports; },
    readManifest: async () => app,
    applyPorts: async (_meta, records) => { applied.push(records); },
    boxAddress: () => '192.0.2.10',
  };
  return { deps, saved, applied };
}

test('the Ports section: open, change the number, close, and open another port of a container', async () => {
  const meta = installed('z2m', []);
  const { deps, applied } = settings(meta);
  let status = await changeAppPorts('z2m', { action: 'open', name: 'mqtt' }, deps);
  assert.deepEqual(status.ports.map((item) => [item.name, item.host, item.open]), [['mqtt', 1883, true]]);
  status = await changeAppPorts('z2m', { action: 'open', name: 'mqtt', host: 1884 }, deps);
  assert.equal(status.ports[0].host, 1884);
  status = await changeAppPorts('z2m', { action: 'add', container: 'broker', protocol: 'udp', containerPort: 5683, host: 5683 }, deps);
  assert.deepEqual(status.ports.find((item) => item.name === 'udp-5683'),
    { name: 'udp-5683', container: 'broker', protocol: 'udp', containerPort: 5683, host: 5683, open: true, source: 'owner' });
  status = await changeAppPorts('z2m', { action: 'close', name: 'mqtt' }, deps);
  assert.deepEqual(status.ports.map((item) => [item.name, item.open]), [['mqtt', false], ['udp-5683', true]]);
  status = await changeAppPorts('z2m', { action: 'close', name: 'udp-5683' }, deps);
  assert.equal(meta.ports, undefined);
  assert.equal(applied.at(-1)!.length, 0);
  assert.equal(status.hostname, 'z2m.example.test');
  assert.equal(status.boxAddress, '192.0.2.10');
});

test('a port opened before the box kept it for Windows discovery stays listed and can be closed, not chosen again', async () => {
  const meta = installed('z2m', [record('tcp-5357', 5357, { source: 'owner' })]);
  const { deps, applied } = settings(meta);
  const status = await changeAppPorts('z2m', { action: 'open', name: 'mqtt' }, deps);
  assert.deepEqual(status.ports.map((item) => [item.name, item.host, item.open]).sort(), [['mqtt', 1883, true], ['tcp-5357', 5357, true]]);
  await changeAppPorts('z2m', { action: 'close', name: 'tcp-5357' }, deps);
  assert.deepEqual(applied.at(-1)!.map((item) => item.host), [1883]);
  await assert.rejects(changeAppPorts('z2m', { action: 'add', container: 'main', protocol: 'tcp', containerPort: 5357, host: 5357 }, deps),
    (error: unknown) => error instanceof PortSettingsError && error.code === 'port-reserved');
  assert.deepEqual(parsePortRecords([record('mdns', 5353)]), []);
  // A restore, and a reinstall from kept data, leave it closed and say so.
  const app = manifest('home', 'Home', [port('wsd', 'tcp', 5357, 1883)]);
  const old = [record('wsd', 5357), record('udp-3702', 3702, { source: 'owner', protocol: 'udp' })];
  for (const config of [{ restoredPorts: old }, { keptPorts: old }]) {
    const plan = await planAppPorts(app, config, registry([]), { reserve: false });
    assert.deepEqual(plan.ports, []);
    assert.deepEqual(plan.warnings.map((warning) => /^Port (\d+) .* is kept for the box now: it stays closed/.exec(warning)?.[1]), ['5357', '3702']);
  }
});

test('the Ports section refuses: reserved 409, taken 409 naming the holder, unknown port 404, unknown container 400', async () => {
  const meta = installed('z2m', [record('mqtt', 1883)]);
  const { deps, saved } = settings(meta, [installed('mosquitto', [record('mqtt', 2883)])]);
  const refused = async (change: Parameters<typeof changeAppPorts>[1], status: number, pattern: RegExp, code?: string) => {
    await assert.rejects(changeAppPorts('z2m', change, deps), (error: unknown) => {
      assert.ok(error instanceof PortSettingsError, String(error));
      assert.equal(error.status, status);
      assert.match(error.message, pattern);
      if (code) assert.equal(error.code, code);
      return true;
    });
  };
  await refused({ action: 'open', name: 'mqtt', host: 3000 }, 409, /^Port 3000 is kept for the box's own services$/, 'port-reserved');
  await refused({ action: 'open', name: 'mqtt', host: 2883 }, 409, /Port 2883 is used by Mosquitto/, 'port-taken');
  await refused({ action: 'open', name: 'voice' }, 404, /no port "voice"/);
  await refused({ action: 'add', container: 'nope', protocol: 'tcp', containerPort: 1, host: 4000 }, 400, /no container "nope"/);
  await refused({ action: 'add', container: 'main', protocol: 'tcp', containerPort: 1, host: 1883 }, 409, /already open for mqtt/);
  await refused({ action: 'add', container: 'main', protocol: 'tcp', containerPort: 1, host: 4000, name: 'mqtt' }, 409, /already has a port named mqtt/);
  assert.equal(saved.length, 0);
  // The holder is in the error for the screen.
  await assert.rejects(changeAppPorts('z2m', { action: 'open', name: 'mqtt', host: 2883 }, deps),
    (error: unknown) => error instanceof PortSettingsError && error.holder?.name === 'Mosquitto');
});

test('a change whose devices fail leaves the record as it was', async () => {
  const meta = installed('z2m', []);
  const { deps, saved } = settings(meta);
  const tries: number[][] = [];
  const failing = async (_meta: InstallMetadata, records: AppPortRecord[]) => {
    tries.push(records.map((item) => item.host));
    if (tries.length === 1) throw new Error('Incus refused');
  };
  await assert.rejects(changeAppPorts('z2m', { action: 'open', name: 'mqtt' }, { ...deps, applyPorts: failing }), /Incus refused/);
  assert.equal(saved.length, 0);
  // A device change that stopped partway is put back to what the record says (nothing open here).
  assert.deepEqual(tries, [[1883], []]);
});

test('an app that may join the home network offers only its sidecars for another port', async () => {
  const meta = installed('z2m', [], { containers: [{ name: 'main' }, { name: 'broker' }] } as Partial<InstallMetadata>);
  const lanApp = { ...manifest('z2m', 'Zigbee2MQTT', [], []), lan: { reason: 'finds devices' } } as unknown as AppManifest;
  const { deps } = settings(meta, [], lanApp);
  await assert.rejects(changeAppPorts('z2m', { action: 'add', container: 'main', protocol: 'tcp', containerPort: 8080, host: 8080 }, deps),
    (error: unknown) => error instanceof PortSettingsError && error.status === 409 && error.code === 'port-home-network');
  const status = await changeAppPorts('z2m', { action: 'add', container: 'broker', protocol: 'tcp', containerPort: 1883, host: 1883 }, deps);
  assert.deepEqual(status.containers, ['broker']);
});

test('an app with no ports never asks the registry; a registry that cannot be read refuses the install by its reason', async () => {
  const unreadable: RegistryDeps = {
    installedApps: async () => { throw new PortSettingsError(409, 'The install record of broken is damaged', 'port-records-damaged'); },
    appName: async (appId) => appId,
  };
  const web = manifest('notes', 'Notes', []);
  assert.deepEqual((await planAppPorts(web, {}, unreadable)).ports, []);
  const refusal = await installPortRefusal(manifest('voice', 'Voice', [port('voice', 'both', 64738, 64738)]), undefined, unreadable);
  assert.deepEqual(refusal, { status: 409, body: { error: 'The install record of broken is damaged', code: 'port-records-damaged' } });
});

test('closing a port needs no registry: a damaged record of another app refuses opening and adding, never closing', async () => {
  const { deps } = settings(installed('z2m', [record('mqtt', 1883)]));
  const damaged: PortSettingsDeps = { ...deps,
    installedApps: async () => { throw new PortSettingsError(409, 'The install record of broken is damaged', 'port-records-damaged'); } };
  for (const change of [{ action: 'open', name: 'mqtt', host: 1884 }, { action: 'add', container: 'main', protocol: 'udp', containerPort: 5683, host: 5683 }] as PortChange[]) {
    await assert.rejects(changeAppPorts('z2m', change, damaged),
      (error: unknown) => error instanceof PortSettingsError && error.code === 'port-records-damaged');
  }
  const status = await changeAppPorts('z2m', { action: 'close', name: 'mqtt' }, damaged);
  assert.equal(status.ports.find((item) => item.name === 'mqtt')?.open, false);
});

test('the dashboard\'s connect card follows a change; a failed push is logged and the change still stands', async () => {
  const meta = installed('z2m', []);
  const { deps } = settings(meta);
  const published: AppPortRecord[][] = [];
  await changeAppPorts('z2m', { action: 'open', name: 'mqtt', host: 1884 }, { ...deps, publish: async (_id, _m, records) => { published.push(records); } });
  assert.deepEqual(published.map((records) => records.map((item) => item.host)), [[1884]]);
  // A change that changes nothing pushes nothing.
  await changeAppPorts('z2m', { action: 'open', name: 'mqtt', host: 1884 }, { ...deps, publish: async (_id, _m, records) => { published.push(records); } });
  assert.equal(published.length, 1);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const status = await changeAppPorts('z2m', { action: 'close', name: 'mqtt' }, { ...deps, publish: async () => { throw new Error('dashboard down'); } });
    assert.equal(status.ports[0].open, false);
  } finally {
    console.warn = warn;
  }
  assert.equal(meta.ports, undefined);
});

test('the connect card: open ports on the box address and the app\'s name; nothing for a web app with no ports', () => {
  const env = process.env.HOST_IP;
  process.env.HOST_IP = '192.0.2.10';
  try {
    const app = { ...manifest('mumble', 'Mumble', [{ ...port('voice', 'both', 64738, 64738), description: 'Voice' }]), noWebAddress: true } as unknown as Record<string, unknown>;
    const meta = { subdomain: 'mumble', domain: 'example.test', ports: [record('voice', 64739, { protocol: 'both', containerPort: 64738 })] };
    assert.deepEqual(withConnect(app, meta).connect, {
      boxAddress: '192.0.2.10', hostname: 'mumble.example.test',
      ports: [{ name: 'voice', protocol: 'both', port: 64739, description: 'Voice' }],
    });
    // Closed everywhere and no web page: the card still says how (no ports).
    assert.deepEqual((withConnect(app, { ...meta, ports: undefined }).connect as { ports: unknown[] }).ports, []);
    // An update passes the ports it is about to keep.
    assert.equal((withConnect(app, meta, []).connect as { ports: unknown[] }).ports.length, 0);
    const web = manifest('notes', 'Notes', []) as unknown as Record<string, unknown>;
    assert.equal(withConnect(web, { subdomain: 'notes', domain: 'example.test' }), web);
  } finally {
    if (env === undefined) delete process.env.HOST_IP; else process.env.HOST_IP = env;
  }
});

test('request bodies are checked', () => {
  assert.deepEqual(parsePortChange({ action: 'open', name: 'mqtt', host: 1884 }), { action: 'open', name: 'mqtt', host: 1884 });
  assert.deepEqual(parsePortChange({ action: 'close', name: 'mqtt' }), { action: 'close', name: 'mqtt' });
  assert.deepEqual(parsePortChange({ action: 'add', container: 'main', protocol: 'both', containerPort: 25565, host: 25565 }),
    { action: 'add', container: 'main', protocol: 'both', containerPort: 25565, host: 25565 });
  for (const bad of [null, [], { action: 'drop', name: 'x' }, { action: 'open' }, { action: 'open', name: 'X' }, { action: 'open', name: 'x', host: 'a' },
    { action: 'add', container: '../x', protocol: 'tcp', containerPort: 1, host: 2000 }, { action: 'add', container: 'main', protocol: 'sctp', containerPort: 1, host: 2000 },
    { action: 'add', container: 'main', protocol: 'tcp', containerPort: 0, host: 2000 }, { action: 'add', container: 'main', protocol: 'tcp', containerPort: 1 }]) {
    assert.throws(() => parsePortChange(bad), (error: unknown) => error instanceof PortSettingsError && error.status === 400, JSON.stringify(bad));
  }
});

test('the status lists declared ports (closed ones on their default) and the owner\'s', () => {
  const app = manifest('mumble', 'Mumble', [{ ...port('voice', 'both', 64738, 64738), description: 'Voice chat' }]);
  const closed = portsStatus(installed('mumble', [], { noWebAddress: true }), app, null);
  assert.deepEqual(closed.ports, [{ name: 'voice', description: 'Voice chat', container: 'main', protocol: 'both', containerPort: 64738, host: 64738, open: false, source: 'manifest' }]);
  assert.equal(closed.noWebAddress, true);
  const open = portsStatus(installed('mumble', [record('voice', 64740, { protocol: 'both', containerPort: 64738 }), record('admin', 6502, { source: 'owner' })]), app, '192.0.2.10');
  assert.deepEqual(open.ports.map((item) => [item.name, item.host, item.open, item.source]), [['voice', 64740, true, 'manifest'], ['admin', 6502, true, 'owner']]);
});

test('after the box\'s address changed, each app\'s ports are set again from its current record, under its lock', async () => {
  const apps = [installed('a', [record('one', 2000)]), installed('b', []), installed('c', [record('two', 2001)]), installed('d', [record('x', 2002)], { lifecycleState: 'installing' } as Partial<InstallMetadata>)];
  const current: Record<string, InstallMetadata> = { a: apps[0], c: installed('c', []) };
  const applied: string[] = [];
  const locked: string[] = [];
  const published: string[] = [];
  const failed = await keepPortsOnBoxAddress({
    installedApps: async () => apps,
    readApp: async (appId) => current[appId] ?? null,
    withApp: async (appId, work) => { locked.push(appId); return work(); },
    apply: async (meta) => { if (meta.appId === 'z') throw new Error('busy'); applied.push(meta.appId); },
    publish: async (meta) => { published.push(meta.appId); },
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(locked, ['a', 'c']);
  // c's owner closed its port meanwhile: nothing is opened again.
  assert.deepEqual(applied, ['a']);
  // The dashboard's card names the new address.
  assert.deepEqual(published, ['a']);
});

test('a TCP health check passes once the port accepts a connection, and gives up at its deadline', async () => {
  const { createServer } = await import('node:net');
  const { waitForTcpHealth } = await import('../src/lib/market/health');
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const open = (server.address() as { port: number }).port;
  try {
    const fast = { address: async () => '127.0.0.1', firstWait: 0, interval: 10 };
    assert.equal(await waitForTcpHealth('app-x', open, 2000, undefined, fast), true);
    // Nobody listens on a port just closed: false at the deadline; no address yet is a failed try, not a crash.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const shut = (closed.address() as { port: number }).port;
    await new Promise((resolve) => closed.close(resolve));
    assert.equal(await waitForTcpHealth('app-x', shut, 200, undefined, fast), false);
    assert.equal(await waitForTcpHealth('app-x', open, 200, undefined, { ...fast, address: async () => null }), false);
    assert.equal(await waitForTcpHealth('app-x', open, 2000, () => true, fast), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ─── Where the engine uses them (read from the source, as the other lifecycle specs do) ─────


const source = (file: string) => readFileSync(path.join(process.env.CONTROL_PANEL_ROOT ?? process.cwd(), file), 'utf8');

test('install: ports are planned (and a clash refused) before anything is created, opened after health, no route without a web page', () => {
  const engine = source('src/lib/market/engine.ts');
  const plan = engine.indexOf('const portPlan = await planAppPorts(');
  assert.ok(plan > 0 && plan < engine.indexOf('installAppLocked(', plan), 'planned before the locked install starts');
  assert.match(engine, /withAppInventory\(\(\) => withAppLifecycle\(appId, \(\) => withPortReservation\(appId,/);
  const open = engine.indexOf('await applyAppPorts(');
  assert.ok(open > engine.indexOf('Step 7c') && open < engine.indexOf('Step 8'), 'ports open after the health checks, before the route');
  assert.match(engine, /if \(manifest\.noWebAddress\) \{\n\s+emit\(onEvent, step, totalSteps, 'skipped'/);
  assert.match(engine, /if \(fa === 'disabled' \|\| manifest\.noWebAddress\) return false;/);
  // The install route's checks run in its job (install-jobs.ts), when the request is made and again at its turn.
  for (const route of ['src/lib/market/install-jobs.ts', 'src/app/api/market/install-url/route.ts']) {
    assert.match(source(route), /const portRefusal = await installPortRefusal\(manifest, (config|body)\.ports, undefined,\n\s+\{ keptPorts: (config|body)\.adoptRetainedData === true \? await keptPortsOf\((config\.appId|manifest\.metadata\.id)\) : undefined \}\);\n\s+if \(portRefusal\) return (Response\.json|\{ refusal: \{ body: portRefusal\.body)/);
  }
  assert.match(source('src/lib/market/install-jobs.ts'), /delete config\.restoredPorts;\n\s+delete config\.keptPorts;/);
});

test('update, rollback, restore, reconciler, domain change and status know about ports and apps with no web page', () => {
  const updater = source('src/lib/market/updater.ts');
  assert.match(updater, /const ports = updatedAppPorts\(installMeta, manifest\);\n\s+if \(installMeta\.ports\?\.length\) \{\n\s+await transaction\.mutate\('apply-app-ports'/);
  assert.match(updater, /if \(ports\.length\) installMeta\.ports = ports;\n\s+else delete installMeta\.ports;/);
  assert.match(updater, /errorCode: 'web-page-changed'/);
  assert.match(source('src/lib/market/update-provider.ts'), /'lan', 'usbDevices', 'gpu', 'execSidecars', 'ports',\s+'jobContainers', 'jobImages', 'routes', 'storageVolumes', 'sharedFolders', 'householdFolders'\] as const;/);
  assert.match(source('src/lib/backup/app-restore.ts'), /restoredPorts: Array\.isArray\(backedUpInstallMeta\?\.ports\) \? backedUpInstallMeta\.ports : \[\],/);
  assert.match(source('src/lib/market/reconciler.ts'), /if \(meta\.noWebAddress \|\| routesPresent\(meta, routes\)\) continue;/);
  assert.match(source('src/lib/reconfigure/index.ts'), /if \(primaryPort <= 0 && primary\?\.healthCheck\?\.type === 'tcp'\)/);
  assert.match(source('src/app/api/market/status/route.ts'), /const baseUrl = !metadata\.noWebAddress && metadata\.subdomain/);
  assert.match(source('src/lib/market/app-prober.ts'), /healthcheck\?\.type === 'tcp' \? await probeTCP\(containerName, healthcheck\)\n\s+: meta\.noWebAddress \? null/);
  assert.match(source('src/instrumentation.ts'), /startPortAddressKeeper\(\);/);
  // The dashboard's connect card: at install, after an update (with the ports it keeps) and on a re-sync.
  assert.match(source('src/lib/market/engine.ts'), /withConnect\(manifest as unknown as Record<string, unknown>, finalMetadata\)/);
  assert.match(updater, /syncAppManifestObjectToUI\(appId, manifest as unknown as Record<string, unknown>, ports\)/);
  // A reinstall from kept data opens the kept ports where the request chose nothing (a restore takes the backup's).
  assert.match(source('src/lib/market/engine.ts'), /planAppPorts\(manifest, \{ ports: config\.ports, restoredPorts: config\.restoredPorts,\n\s+keptPorts: restoreOptions\?\.retainedRuntimes && config\.restoredPorts === undefined \? await keptPortsOf\(appId\) : undefined \}\)/);
  assert.match(source('src/lib/admission/retained-answer.ts'), /retained: true as const, version: retained\.installedVersion, existingAccess, ports,/);
  // A new domain: the card names the app by its new address.
  assert.match(source('src/lib/reconfigure/index.ts'), /meta\.domain = newDomain;\n\s+await saveInstallMetadata\(meta\);\n\n[^]*?syncAppManifestObjectToUI\(appId, manifest as unknown as Record<string, unknown>, meta\.ports \?\? \[\]\)/);
  const sync = source('src/lib/market/ui-manifest-sync.ts');
  assert.match(sync, /body: JSON\.stringify\(\{ manifest: withConnect\(manifest as unknown as Record<string, unknown>, metadata\) \}\)/);
  assert.match(sync, /manifest = withConnect\(manifest, meta, ports \?\? meta\?\.ports\);/);
});

test('existing LAN mappings on the new Drive gateway port survive updates and restores', async () => {
  const old = record('editor', 3004, { source: 'owner' });
  assert.deepEqual(parsePortRecords([old]), [old]);
  const app = manifest('demo', 'Demo', []);
  assert.deepEqual(updatedAppPorts({ ports: [old] }, app), [old]);
  const restored = await planAppPorts(app, { restoredPorts: [old] }, registry([]), { reserve: false });
  assert.deepEqual(restored.ports, [old]);
  assert.throws(() => checkPortChoices({ editor: 3004 }, [old]), /kept for the box/);
});

test('a declared port already open on 3004 is kept on main or a sidecar', async () => {
  const editor = port('editor', 'tcp', 8080, 3004);
  for (const container of ['main', 'broker']) {
    const app = container === 'main' ? manifest('demo', 'Demo', [editor]) : manifest('demo', 'Demo', [], [editor]);
    const old = record('editor', 3004, { container, containerPort: 8080 });
    assert.deepEqual(updatedAppPorts({ ports: [old] }, app), [old]);
    const plan = await planAppPorts(app, { restoredPorts: [old] }, registry([]), { reserve: false });
    assert.deepEqual(plan.ports, [old]);
  }
});

test('a manifest from before a port was reserved still loads where it is installed', () => {
  const doc = (host: number) => ({ ports: [{ name: 'web', protocol: 'tcp', container: 80, host }] });
  const refusals = (host: number) =>
    (FrozenAppSchema.safeParse(doc(host)).error?.issues ?? []).filter(issue => issue.path.join('.') === 'ports.0.host').length;
  for (const later of [3004, 3702, 5357]) assert.equal(refusals(later), 0, String(later));
  for (const always of [3003, 5353]) assert.equal(refusals(always), 1, String(always));
});
