import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assignmentPresent, parseHostUsbDevices, parseUsbAssignments, resolveUsbPick, resolveUsbPicks, usbChoices, usbDevicesFor,
  usbIncusDevice, usbSlots, type HostUsbDevice, type UsbSlot,
} from '../src/lib/market/usb-devices';
import { planAppDevices } from '../src/lib/market/app-devices';
import { changeAppDevices, type DeviceSettingsDeps } from '../src/lib/market/app-device-settings';
import { createUsbWatch } from '../src/lib/market/usb-watch';
import type { AppManifest, ContainerSpec, InstallMetadata } from '../src/lib/market/types';

// USB devices for apps: Spine's list, the owner's pick, the Incus device, the record, the settings and the watch.

const spineList = {
  schema: 'youeye.usb-devices.v1',
  devices: [
    { id: '1-1.4', vendor_id: '10c4', product_id: 'ea60', manufacturer: 'Example', product: 'Zigbee dongle', serial: 'a1b2', bus: 1, device: 5,
      serial_ports: ['usb-Example_Zigbee_dongle_a1b2-if00-port0'] },
    { id: '1-2', vendor_id: '0658', product_id: '0200', product: 'Z-Wave stick', bus: 1, device: 6, serial_ports: ['usb-0658_0200-if00'] },
    { id: '1-3', vendor_id: '04a9', product_id: '176d', product: 'Printer', serial: 'has space', bus: 1, device: 7, serial_ports: [] },
    { id: 'x', vendor_id: '1', product_id: '2', serial_ports: [] },
    { id: '1-4', vendor_id: 'abcd', product_id: 'ef01', serial_ports: ['bad name;'] },
  ],
};
const devices = parseHostUsbDevices(spineList);

const manifest = (): AppManifest => ({
  metadata: { id: 'zigbee2mqtt', name: 'Zigbee2MQTT' },
  containers: [
    { name: 'app', type: 'oci', image: 'example/z2m:1', primary: true,
      usb: [{ name: 'zigbee', kind: 'serial', label: 'Zigbee radio', path: '/dev/ttyUSB0', match: [{ vendorid: '10c4' }] }] } as ContainerSpec,
    { name: 'printer', type: 'oci', image: 'example/cups:1', usb: [{ name: 'printer', kind: 'raw', label: 'Printer' }] } as ContainerSpec,
  ],
  credentials: [{ label: 'Owner', username: 'owner', password: 'x' }],
}) as unknown as AppManifest;

test("Spine's list is checked: bad ids, a serial with a space and odd port names are left out", () => {
  assert.deepEqual(devices.map((device) => device.id), ['1-1.4', '1-2', '1-3', '1-4']);
  assert.equal(devices[2].serial, undefined);
  assert.deepEqual(devices[3].serialPorts, []);
});

test('the owner picks a port for a serial slot and a device for a raw one, the ones the app expects first', () => {
  const [zigbee, printer] = usbSlots(manifest());
  assert.deepEqual(usbSlots(manifest()).map((slot) => `${slot.container}/${slot.name}`), ['app/zigbee', 'printer/printer']);
  const serialChoices = usbChoices(zigbee, devices);
  assert.deepEqual(serialChoices.map((choice) => [choice.value, choice.matches]), [
    ['serial:usb-Example_Zigbee_dongle_a1b2-if00-port0', true],
    ['serial:usb-0658_0200-if00', false],
  ]);
  assert.equal(serialChoices[0].label, 'Example Zigbee dongle (10c4:ea60)');
  assert.equal(usbChoices(printer, devices).length, 4);
  const pick = resolveUsbPick(zigbee, serialChoices[0].value, devices);
  assert.deepEqual(pick, { name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', serial: 'a1b2',
    byId: 'usb-Example_Zigbee_dongle_a1b2-if00-port0', product: 'Zigbee dongle' });
  assert.deepEqual(usbIncusDevice(zigbee, pick),
    { type: 'unix-char', source: '/dev/serial/by-id/usb-Example_Zigbee_dongle_a1b2-if00-port0', path: '/dev/ttyUSB0', required: 'false' });
  const raw = resolveUsbPick(printer, 'usb:04a9:176d:', devices);
  assert.deepEqual(usbIncusDevice(printer, raw), { type: 'usb', vendorid: '04a9', productid: '176d', required: 'false' });
  assert.throws(() => resolveUsbPick(zigbee, 'serial:usb-not-here', devices), /not plugged in/);
  assert.throws(() => resolveUsbPicks(usbSlots(manifest()), { other: 'x' }, devices), /no USB device "other"/);
  assert.deepEqual(resolveUsbPicks(usbSlots(manifest()), { zigbee: null }, devices), []);
});

test("each container gets only its own devices; a record's devices are kept only where they fit the slots", () => {
  const slots = usbSlots(manifest());
  const assignments = parseUsbAssignments([
    { name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-Example_Zigbee_dongle_a1b2-if00-port0' },
    { name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-dup' },
    { name: 'printer', container: 'printer', kind: 'serial', vendorid: '04a9', productid: '176d' },
    { name: 'gone', container: 'app', kind: 'raw', vendorid: '0001', productid: '0002' },
    { name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: '../../etc/passwd' },
  ], slots);
  assert.deepEqual(assignments.map((assignment) => assignment.byId), ['usb-Example_Zigbee_dongle_a1b2-if00-port0']);
  assert.deepEqual(Object.keys(usbDevicesFor('app', slots, assignments)), ['usb-zigbee']);
  assert.deepEqual(usbDevicesFor('printer', slots, assignments), {});
  assert.equal(assignmentPresent(assignments[0], devices), true);
  assert.equal(assignmentPresent(assignments[0], devices.slice(1)), false);
});

test('a restored device that is not plugged in is a warning, never a failure; an install takes only plugged-in devices', async () => {
  const restored = await planAppDevices(manifest(), {
    restoredUsbDevices: [{ name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-Example_Zigbee_dongle_a1b2-if00-port0', product: 'Zigbee dongle' }],
  }, { restoring: true, usbDevices: async () => [] });
  assert.equal(restored.usb.length, 1);
  assert.match(restored.warnings[0], /Zigbee dongle for Zigbee radio is not plugged in: Zigbee2MQTT starts without it/);
  const install = await planAppDevices(manifest(), { usb: { zigbee: 'serial:usb-Example_Zigbee_dongle_a1b2-if00-port0' } },
    { restoring: false, usbDevices: async () => devices });
  assert.equal(install.usb[0].byId, 'usb-Example_Zigbee_dongle_a1b2-if00-port0');
  await assert.rejects(planAppDevices(manifest(), { usb: { zigbee: 'serial:usb-gone' } }, { restoring: false, usbDevices: async () => devices }), /not plugged in/);
});

function settingsFixture(meta: Partial<InstallMetadata> = {}) {
  let saved: InstallMetadata | undefined;
  const applied: Array<{ container: string; wanted: unknown }> = [];
  const restarts: string[] = [];
  const record = {
    appId: 'zigbee2mqtt', subdomain: 'z2m', domain: 'example.test', enableSSO: false, installedAt: 'now', integration: 'basic',
    lifecycleState: 'active', sourceId: 'official',
    containers: [
      { name: 'app', containerName: 'zigbee2mqtt-app', type: 'oci', primary: true },
      { name: 'printer', containerName: 'zigbee2mqtt-printer', type: 'oci' },
    ],
    ...meta,
  } as InstallMetadata;
  const deps: DeviceSettingsDeps = {
    readMetadata: async () => structuredClone(saved ?? record),
    saveMetadata: async (value) => { saved = structuredClone(value); },
    readManifest: async () => ({ ...manifest(), lan: { reason: 'Finds devices', discovery: [] } }) as AppManifest,
    usbDevices: async () => devices,
    lanParent: async () => ({ kind: 'wired', interface: 'enp1s0', address: '192.0.2.10', gateway: '192.0.2.1' }),
    ensureHomeNetwork: async () => undefined,
    applyDevices: async (container, wanted) => { applied.push({ container, wanted }); return true; },
    isRunning: async () => true,
    restart: async (container) => { restarts.push(container); },
    lanAddress: async () => '192.0.2.57',
  };
  return { deps, applied, restarts, get saved() { return saved; } };
}

test('settings: picking a device plugs it in without a restart; the home network switch restarts the app', async () => {
  const fixture = settingsFixture();
  const status = await changeAppDevices('zigbee2mqtt', { usb: { zigbee: 'serial:usb-Example_Zigbee_dongle_a1b2-if00-port0' } }, fixture.deps);
  assert.deepEqual(fixture.restarts, []);
  assert.equal(fixture.saved?.usbDevices?.[0].byId, 'usb-Example_Zigbee_dongle_a1b2-if00-port0');
  assert.equal(status.usb[0].assigned?.present, true);
  assert.deepEqual(fixture.applied.map((entry) => entry.container), ['zigbee2mqtt-app', 'zigbee2mqtt-printer']);
  const joined = await changeAppDevices('zigbee2mqtt', { joinHomeNetwork: true }, fixture.deps);
  assert.deepEqual(fixture.restarts, ['zigbee2mqtt-app']);
  assert.equal(joined.lan?.enabled, true);
  assert.equal(joined.lan?.address, '192.0.2.57');
  const hwaddr = fixture.saved?.lan?.hwaddr;
  assert.match(hwaddr ?? '', /^10:66:6a:/);
  const left = await changeAppDevices('zigbee2mqtt', { joinHomeNetwork: false, usb: { zigbee: null } }, fixture.deps);
  assert.equal(left.lan?.enabled, false);
  assert.equal(fixture.saved?.lan?.hwaddr, hwaddr, 'the MAC stays for the next time');
  assert.equal(fixture.saved?.usbDevices, undefined);
  assert.equal(fixture.restarts.length, 2);
});

test('settings refuse a device that is not plugged in, a Wi-Fi box and a gate-only app', async () => {
  const fixture = settingsFixture();
  await assert.rejects(changeAppDevices('zigbee2mqtt', { usb: { zigbee: 'serial:usb-gone' } }, fixture.deps), /not plugged in/);
  fixture.deps.lanParent = async () => ({ kind: 'wireless', detail: 'The box is on Wi-Fi.' });
  await assert.rejects(changeAppDevices('zigbee2mqtt', { joinHomeNetwork: true }, fixture.deps), /Wi-Fi/);
  const gated = settingsFixture();
  gated.deps.readManifest = async () => ({ ...manifest(), credentials: [], lan: { reason: 'x', discovery: [] } }) as unknown as AppManifest;
  await assert.rejects(changeAppDevices('zigbee2mqtt', { joinHomeNetwork: true }, gated.deps), /only by the YouEye sign-in/);
  assert.equal(fixture.saved, undefined);
});

test('the USB watch gives a serial device back after a replug, never at its first look, and leaves busy apps alone', async () => {
  let plugged = true;
  let busy = false;
  const applied: string[][] = [];
  const meta = {
    appId: 'zigbee2mqtt', lifecycleState: 'active',
    containers: [{ name: 'app', containerName: 'zigbee2mqtt-app', type: 'oci', primary: true }],
    usbDevices: [{ name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-Example_Zigbee_dongle_a1b2-if00-port0' }],
  } as unknown as InstallMetadata;
  const watch = createUsbWatch({
    apps: async () => [meta],
    manifest: async () => manifest(),
    devices: async (): Promise<HostUsbDevice[]> => (plugged ? devices : devices.slice(1)),
    busy: () => busy,
    hold: (_appId, work) => work(),
    isRunning: async () => true,
    apply: async (_container, usb) => { applied.push(Object.keys(usb)); },
    log: () => undefined,
  });
  await watch.tick(0);
  assert.deepEqual(applied, [], 'present at the first look: left as it is');
  plugged = false;
  await watch.tick(5_000);
  plugged = true;
  busy = true;
  await watch.tick(10_000);
  assert.deepEqual(applied, [], 'held by another operation');
  busy = false;
  await watch.tick(15_000);
  assert.deepEqual(applied, [[], ['usb-zigbee']], 'out, then back in');
  await watch.tick(20_000);
  assert.equal(applied.length, 2);
});

test('only safe slots and paths become devices', () => {
  const slot: UsbSlot = { name: 'zigbee', kind: 'serial', label: 'x', path: '/dev/../etc', container: 'app' };
  assert.throws(() => usbIncusDevice(slot, { name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-x' }));
});

test('an update sets the release devices again: a dropped slot goes, a moved path moves, the home network NIC follows the release', async () => {
  const { updatedAppDevices } = await import('../src/lib/market/app-devices');
  const hwaddr = '10:66:6a:01:02:03';
  const record = {
    containers: [
      { name: 'app', containerName: 'app-z2m-app', type: 'oci', primary: true },
      { name: 'printer', containerName: 'app-z2m-printer', type: 'oci' },
    ],
    lan: { enabled: true, hwaddr },
    usbDevices: [
      { name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-Zb-if00-port0' },
      { name: 'printer', container: 'printer', kind: 'raw', vendorid: '04a9', productid: '176d' },
    ],
  } as unknown as InstallMetadata;
  const lanApp = { ...manifest(), lan: { reason: 'Finds devices.' } } as AppManifest;

  // Same release shape: the same devices, the NIC on the app's own container only.
  const same = updatedAppDevices(record, lanApp, 'official');
  assert.deepEqual(same.containers.map((container) => [container.containerName, Object.keys(container.wanted.usb), Boolean(container.wanted.lan)]),
    [['app-z2m-app', ['usb-zigbee'], true], ['app-z2m-printer', ['usb-printer'], false]]);
  assert.equal(same.containers[0].wanted.lan?.hwaddr, hwaddr);
  assert.deepEqual(same.lan, { enabled: true, hwaddr });
  assert.equal(same.usbDevices?.length, 2);

  // The release drops the printer slot and moves the radio: its device goes, the path follows; the record forgets it.
  const moved = structuredClone(lanApp);
  moved.containers[0].usb = [{ name: 'zigbee', kind: 'serial', label: 'Zigbee radio', path: '/dev/ttyACM0' }];
  delete moved.containers[1].usb;
  const next = updatedAppDevices(record, moved, 'official');
  assert.equal(next.containers[0].wanted.usb['usb-zigbee'].path, '/dev/ttyACM0');
  assert.deepEqual(next.containers[1].wanted.usb, {});
  assert.deepEqual(next.usbDevices?.map((assignment) => assignment.name), ['zigbee']);

  // A release without `lan:`, or without a sign-in of its own (it would be open there past the gate), leaves it; the
  // MAC is kept for a later return.
  for (const release of [manifest(), { ...lanApp, credentials: undefined } as AppManifest]) {
    const left = updatedAppDevices(record, release, 'official');
    assert.equal(left.containers[0].wanted.lan, null);
    assert.deepEqual(left.lan, { enabled: false, hwaddr });
  }

  // An app that never had either: nothing to set, the record unchanged.
  const plain = updatedAppDevices({ containers: record.containers } as InstallMetadata, manifest(), 'official');
  assert.equal(plain.lan, undefined);
  assert.equal(plain.usbDevices, undefined);
  assert.ok(plain.containers.every((container) => !container.wanted.lan && !Object.keys(container.wanted.usb).length));
});

test('an update whose release drops every USB slot takes every usb-* device away and forgets the picks', async () => {
  const { readFileSync } = await import('node:fs');
  const { updatedAppDevices } = await import('../src/lib/market/app-devices');
  const record = {
    containers: [{ name: 'app', containerName: 'app-z2m-app', type: 'oci', primary: true }],
    usbDevices: [{ name: 'zigbee', container: 'app', kind: 'serial', vendorid: '10c4', productid: 'ea60', byId: 'usb-Zb-if00-port0' }],
  } as unknown as InstallMetadata;
  const release = structuredClone(manifest());
  for (const container of release.containers) delete container.usb;
  const next = updatedAppDevices(record, release, 'official');
  // The container still gets the step (it had a device), with no USB device wanted: applyContainerDevices removes it.
  assert.deepEqual(next.containers.map((container) => [container.containerName, container.wanted.usb]), [['app-z2m-app', {}]]);
  assert.equal(next.usbDevices, undefined);
  // The updater runs the step because the app had devices, and drops the record's picks; a rollback restores both
  // (the runtime copy's devices and the `usbDevices` key, update-secrets-credentials.spec.ts).
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  assert.match(updater, /if \(installMeta\.lan \|\| installMeta\.usbDevices\?\.length \|\| originalInstallMeta\.gpu \|\| devices\.gpu\) \{\n\s+await transaction\.mutate\('apply-app-devices'/);
  assert.match(updater, /if \(devices\.usbDevices\) installMeta\.usbDevices = devices\.usbDevices;\n\s+else delete installMeta\.usbDevices;/);
});
