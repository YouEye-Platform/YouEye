import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appliedGpu, boxMemoryMiB, containerImage, gpuDevicesFor, gpuHeldByMemory, gpuImagesDiffer, gpuIncusDevice, gpuPlacement,
  gpuPlacementRecord, gpuVariables, parseHostGpus, parseHostMemoryMiB, pickGpu, readHostGpus, recordedGpuPlacement,
  resetHostGpuCache, type GpuPlacement, type GpuVendor, type HostGpuState,
} from '../src/lib/market/gpu';
import { applyContainerDevices, GpuRefusedError, planAppDevices, planAppGpu, updatedAppDevices } from '../src/lib/market/app-devices';
import { appGpuStatus, applyGpuLive, changeAppGpu, gpuChangeKind, GpuSwitchError, type GpuSwitchDeps } from '../src/lib/market/app-gpu';
import { createGpuWatch, gpuUpdateNotStarted, type GpuWatchUpdateResult } from '../src/lib/market/gpu-watch';
import { AppLifecycleAdmissionError, AppLifecycleBusyError } from '../src/lib/market/update-admission';
import { planAppUpdateInventory } from '../src/lib/market/update-inventory';
import { directMarketAppToMarketApp } from '../src/lib/market/direct-apps';
import { appFixture } from './fixtures/app-format';
import type { AppManifest, ContainerSpec, InstallMetadata } from '../src/lib/market/types';

// The box's GPU for apps: detection, the install's plan, the device, updates, the switch and the watch.

const intelCard = {
  driver: 'i915', driver_version: '6.12', pci_address: '0000:00:02.0', vendor: 'Intel Corporation', vendor_id: '8086',
  product: 'UHD Graphics 620', product_id: '5917', drm: { id: 0, card_name: 'card0', render_name: 'renderD128' },
};
const amdCard = {
  driver: 'amdgpu', pci_address: '0000:03:00.0', vendor: 'Advanced Micro Devices, Inc. [AMD/ATI]', vendor_id: '1002',
  product: 'Navi 23', drm: { id: 1, card_name: 'card1', render_name: 'renderD129' },
};
const nvidiaCard = { driver: 'nvidia', pci_address: '0000:04:00.0', vendor_id: '10de', product: 'GA106', drm: { render_name: 'renderD130' } };
const resources = (...cards: unknown[]) => ({ cpu: {}, gpu: { cards, total: cards.length } });
const stateOf = (...cards: unknown[]): HostGpuState => {
  const gpus = parseHostGpus(resources(...cards));
  return { gpus, chosen: pickGpu(gpus), memoryMiB: null, readAt: 0 };
};

const PIN = `@sha256:${'a'.repeat(64)}`;
const at = (vendor: GpuVendor | null, ...held: string[]): GpuPlacement => ({ vendor, held });
// v3.4.1-openvino
const OPENVINO = `ghcr.io/immich-app/immich-machine-learning@sha256:${'b'.repeat(64)}`;

function manifest(options: { required?: boolean; images?: boolean; mlMemory?: number } = {}): AppManifest {
  return {
    metadata: { id: 'immich', name: 'Immich' },
    containers: [
      { name: 'main', type: 'oci', primary: true, image: `ghcr.io/immich-app/immich-server${PIN}`,
        gpu: { use: ['video'], need: options.required ? 'required' : 'optional' } } as ContainerSpec,
      { name: 'ml', type: 'oci', image: `ghcr.io/immich-app/immich-machine-learning${PIN}`,
        gpu: { use: ['compute'], need: 'optional', ...(options.images === false ? {} : { images: { intel: OPENVINO } }),
          ...(options.mlMemory ? { memory: options.mlMemory } : {}) } } as ContainerSpec,
      { name: 'redis', type: 'oci', image: `docker.io/valkey/valkey${PIN}` } as ContainerSpec,
    ],
    setups: [],
  } as unknown as AppManifest;
}
const plainManifest = { metadata: { id: 'demo', name: 'Demo' }, containers: [{ name: 'main', type: 'oci', primary: true, image: 'x' }] } as unknown as AppManifest;

// ─── Detection ────────────────────────────────────────────

test('GPUs come from Incus resources: AMD, Intel, none, and two of them; picked by PCI address, Intel first', () => {
  const intel = stateOf(intelCard);
  assert.deepEqual(intel.gpus, [{ vendor: 'intel', driver: 'i915', pci: '0000:00:02.0', render: 'renderD128', product: 'UHD Graphics 620', supported: true }]);
  assert.equal(intel.chosen?.pci, '0000:00:02.0');
  const amd = stateOf(amdCard);
  assert.equal(amd.chosen?.vendor, 'amd');
  assert.equal(amd.chosen?.render, 'renderD129');
  // None: no cards, no gpu key at all, an NVIDIA card (not for apps yet), a card without its driver or render node.
  assert.equal(stateOf().chosen, null);
  assert.deepEqual(parseHostGpus({ cpu: {} }), []);
  assert.deepEqual(parseHostGpus(null), []);
  assert.equal(stateOf(nvidiaCard).chosen, null);
  assert.equal(stateOf(nvidiaCard).gpus[0].supported, false);
  assert.equal(stateOf({ ...intelCard, driver: 'vfio-pci' }).chosen, null);
  assert.equal(stateOf({ ...intelCard, drm: {} }).chosen, null);
  // Two GPUs: Intel before AMD whatever the order; two of a kind, the lower PCI address. The render node goes with
  // the card it belongs to, never by its name.
  assert.equal(stateOf(amdCard, intelCard).chosen?.vendor, 'intel');
  const twoAmd = stateOf({ ...amdCard, pci_address: '0000:05:00.0', drm: { render_name: 'renderD128' } }, amdCard);
  assert.deepEqual([twoAmd.chosen?.pci, twoAmd.chosen?.render], ['0000:03:00.0', 'renderD129']);
  // What is unsafe in an Incus device is left out: a bad PCI address drops the card, a bad render name means none.
  assert.deepEqual(parseHostGpus(resources({ ...intelCard, pci_address: '../../x' })), []);
  assert.equal(parseHostGpus(resources({ ...intelCard, drm: { render_name: 'renderD128/../../sda' } }))[0].render, null);
  assert.equal(parseHostGpus(resources({ ...intelCard, product: 'UHD\u001b[31m 620' }))[0].product, 'UHD[31m 620');
});

test('the GPU read is cached; a failed read keeps the last answer and fails only when there is none', async () => {
  resetHostGpuCache();
  await assert.rejects(readHostGpus({ read: async () => { throw new Error('Incus is down'); } }), /Incus is down/);
  let reads = 0;
  const read = async () => { reads++; return resources(intelCard); };
  assert.equal((await readHostGpus({ read })).chosen?.vendor, 'intel');
  await readHostGpus({ read });
  assert.equal(reads, 1, 'cached');
  assert.equal((await readHostGpus({ refresh: true, read: async () => resources(amdCard) })).chosen?.vendor, 'amd');
  assert.equal((await readHostGpus({ refresh: true, read: async () => { throw new Error('busy'); } })).chosen?.vendor, 'amd');
  resetHostGpuCache();
});

// ─── The device and the images ────────────────────────────

test('gpu0 is a unix-char device: the host render node at /dev/dri/renderD128, not required, root group 0660', () => {
  const chosen = stateOf(amdCard).chosen!;
  assert.deepEqual(gpuIncusDevice({}, chosen),
    { type: 'unix-char', source: '/dev/dri/renderD129', path: '/dev/dri/renderD128', required: 'false', gid: '0', mode: '0660' });
  assert.deepEqual(gpuIncusDevice({ gid: 44, mode: '0666' }, chosen).gid, '44');
  assert.deepEqual(gpuDevicesFor(manifest().containers[0], chosen, []), { gpu0: gpuIncusDevice({}, chosen) });
  assert.deepEqual(gpuDevicesFor(manifest().containers[2], chosen, []), {}, 'a container that does not ask');
  assert.deepEqual(gpuDevicesFor(manifest().containers[0], null, []), {}, 'no GPU in use');
  assert.throws(() => gpuIncusDevice({}, { render: 'card0' }), /render node/);
});

test('a sidecar runs its image for the GPU vendor while the app uses that GPU, else its own', () => {
  const [, ml, redis] = manifest().containers;
  assert.equal(containerImage(ml, at('intel')), OPENVINO);
  assert.equal(containerImage(ml, at('amd')), ml.image, 'AMD machine learning stays on the processor');
  assert.equal(containerImage(ml, at(null)), ml.image);
  assert.equal(containerImage(redis, at('intel')), redis.image);
  assert.equal(gpuImagesDiffer(manifest(), at(null), at('intel')), true);
  assert.equal(gpuImagesDiffer(manifest(), at(null), at('amd')), false);
  assert.deepEqual(gpuVariables('intel'), { vendor: 'intel', render: '/dev/dri/renderD128', on: 'true' });
  assert.deepEqual(gpuVariables(null), { vendor: 'none', render: '/dev/dri/renderD128', on: 'false' });
  assert.equal(appliedGpu({ gpu: { on: true, applied: 'none' } }), null);
});

test('a container that needs more memory than the box has runs as if there were no GPU; the others still use it', async () => {
  const chosen = stateOf(intelCard).chosen!;
  const small = manifest({ mlMemory: 6144 });
  const [main, ml] = small.containers;
  // A 4 GiB box: the machine learning keeps its own image and gets no render node; the server still converts video.
  const fourGiBPlacement = gpuPlacement(small, 'intel', 4096);
  assert.deepEqual(fourGiBPlacement, at('intel', 'ml'));
  assert.equal(containerImage(ml, fourGiBPlacement), ml.image);
  assert.deepEqual(gpuDevicesFor(ml, chosen, fourGiBPlacement.held), {});
  assert.deepEqual(gpuDevicesFor(main, chosen, fourGiBPlacement.held), { gpu0: gpuIncusDevice({}, chosen) });
  assert.equal(gpuImagesDiffer(small, at(null), fourGiBPlacement), false, 'the switch changes no image there: live');
  assert.deepEqual(gpuPlacement(small, null, 4096), at(null), 'no GPU: nothing is held');
  assert.deepEqual(gpuHeldByMemory(small, 4096), { use: ['compute'], neededMiB: 6144 });
  assert.deepEqual(gpuHeldByMemory(small, 0), { use: ['compute'], neededMiB: 6144 }, 'what the catalog tells the install dialog');
  // Enough memory, or memory not known (never a reason to take the GPU away): the GPU image and the device.
  for (const memory of [6144, 16384, null]) {
    const placement = gpuPlacement(small, 'intel', memory);
    assert.equal(containerImage(ml, placement), OPENVINO);
    assert.deepEqual(gpuDevicesFor(ml, chosen, placement.held), { gpu0: gpuIncusDevice({}, chosen) });
    assert.equal(gpuHeldByMemory(small, memory), null);
  }
  // Memory not known keeps the record's containers where they are.
  assert.deepEqual(gpuPlacement(small, 'intel', null, fourGiBPlacement), fourGiBPlacement);
  assert.equal(gpuHeldByMemory(manifest(), 1024), null, 'a manifest without gpu.memory holds nothing back');
  // The memory comes with the GPUs (`memory.total`, bytes), and is what the functions use when not told.
  assert.equal(parseHostMemoryMiB({ memory: { total: 4294967296 } }), 4096);
  assert.equal(parseHostMemoryMiB({ memory: { total: 'lots' } }), null);
  assert.equal(parseHostMemoryMiB({}), null);
  resetHostGpuCache();
  assert.equal(boxMemoryMiB(), null);
  await readHostGpus({ refresh: true, read: async () => ({ ...resources(intelCard), memory: { total: 4 * 1073741824 - 300 * 1048576 } }) });
  assert.equal(boxMemoryMiB(), 3796);
  assert.deepEqual(gpuPlacement(small, 'intel'), fourGiBPlacement);
  resetHostGpuCache();
  // The status says what stays on the processor, only where the box has a GPU.
  const fourGiB = { ...stateOf(intelCard), memoryMiB: 4096 };
  assert.deepEqual(appGpuStatus(small, { gpu: { on: true, applied: 'intel' } }, fourGiB)?.lowMemory, { use: ['compute'], neededMiB: 6144 });
  assert.equal(appGpuStatus(small, { gpu: { on: true, applied: 'intel' } }, { ...fourGiB, memoryMiB: 8192 })?.lowMemory, undefined);
  assert.equal(appGpuStatus(small, { gpu: { on: true, applied: 'none' } }, { ...stateOf(), memoryMiB: 4096 })?.lowMemory, undefined);
});

test('applying devices puts gpu0 in, re-points it, takes it out, keeps it when left out, and never replaces a foreign one', async () => {
  type Devices = Record<string, Record<string, string>>;
  let current: Devices = { eth0: { type: 'nic', network: 'yeapp4', name: 'eth0' }, 'usb-zigbee': { type: 'unix-char', source: '/dev/serial/by-id/x', path: '/dev/ttyUSB0', required: 'false' } };
  const deps = {
    incus: async <T,>(method: string, _path: string, body?: unknown) => {
      if (method === 'PUT') current = structuredClone((body as { devices: Devices }).devices);
      return { type: 'sync', metadata: { name: 'app-immich', config: {}, devices: structuredClone(current) } as T };
    },
    wait: async () => undefined,
  };
  const usb = { 'usb-zigbee': current['usb-zigbee'] };
  const intel = gpuDevicesFor(manifest().containers[0], stateOf(intelCard).chosen, []);
  assert.equal(await applyContainerDevices('app-immich', { usb, lan: null, gpu: intel }, deps), true);
  assert.equal(current.gpu0.source, '/dev/dri/renderD128');
  assert.equal(await applyContainerDevices('app-immich', { usb, lan: null, gpu: intel }, deps), false, 'nothing to change');
  const amd = gpuDevicesFor(manifest().containers[0], stateOf(amdCard).chosen, []);
  assert.equal(await applyContainerDevices('app-immich', { usb, lan: null, gpu: amd }, deps), true);
  assert.equal(current.gpu0.source, '/dev/dri/renderD129');
  // Left out (a USB or home network change): kept as it is.
  assert.equal(await applyContainerDevices('app-immich', { usb: {}, lan: null }, deps), true);
  assert.equal(current.gpu0.source, '/dev/dri/renderD129');
  assert.equal(current['usb-zigbee'], undefined);
  // `{}`: none.
  assert.equal(await applyContainerDevices('app-immich', { usb: {}, lan: null, gpu: {} }, deps), true);
  assert.equal(current.gpu0, undefined);
  current.gpu0 = { type: 'disk', source: '/srv', path: '/mnt' };
  await assert.rejects(applyContainerDevices('app-immich', { usb: {}, lan: null, gpu: intel }, deps), /did not make/);
});

// ─── Install and restore ──────────────────────────────────

test('install: on by default where the box has a GPU, the processor where it has none; a required GPU is refused without one', async () => {
  const intel = async () => stateOf(intelCard);
  const none = async () => stateOf();
  const unknown = async (): Promise<HostGpuState> => { throw new Error('Incus is down'); };
  const on = await planAppGpu(manifest(), {}, { restoring: false, gpus: intel });
  assert.equal(on.gpu?.vendor, 'intel');
  assert.deepEqual(on.gpuRecord, { on: true, applied: 'intel' });
  const off = await planAppGpu(manifest(), { gpu: false }, { restoring: false, gpus: intel });
  assert.equal(off.gpu, null);
  assert.deepEqual(off.gpuRecord, { on: false, applied: 'none' });
  // No GPU: the switch stays on, so a GPU added later is used.
  const noGpu = await planAppGpu(manifest(), {}, { restoring: false, gpus: none });
  assert.deepEqual([noGpu.gpu, noGpu.gpuRecord], [null, { on: true, applied: 'none' }]);
  assert.deepEqual((await planAppGpu(manifest(), {}, { restoring: false, gpus: unknown })).gpuRecord, { on: true, applied: 'none' });
  // Refused: the GPU asked for explicitly on a box without one, an app that does not use one, a required one.
  await assert.rejects(planAppGpu(manifest(), { gpu: true }, { restoring: false, gpus: none }), GpuRefusedError);
  await assert.rejects(planAppGpu(plainManifest, { gpu: true }, { restoring: false, gpus: intel }), /does not use a GPU/);
  assert.deepEqual(await planAppGpu(plainManifest, {}, { restoring: false, gpus: intel }), {});
  await assert.rejects(planAppGpu(manifest({ required: true }), {}, { restoring: false, gpus: none }), /needs a GPU \(AMD or Intel\), and this box has none/);
  await assert.rejects(planAppGpu(manifest({ required: true }), {}, { restoring: false, gpus: unknown }), /could not tell/);
  await assert.rejects(planAppGpu(manifest({ required: true }), { gpu: false }, { restoring: false, gpus: intel }), /can't be installed with the GPU off/);
});

test('restore: the backed-up switch comes back; on a box without the GPU the app uses the processor, with a warning', async () => {
  const restored = await planAppDevices(manifest({ required: true }), { restoredGpu: true },
    { restoring: true, gpus: async () => stateOf(), usbDevices: async () => [] });
  assert.equal(restored.gpu, null);
  assert.deepEqual(restored.gpuRecord, { on: true, applied: 'none' });
  assert.match(restored.warnings.join('\n'), /This box has no GPU: Immich uses the processor/);
  const kept = await planAppDevices(manifest(), { restoredGpu: false }, { restoring: true, gpus: async () => stateOf(intelCard), usbDevices: async () => [] });
  assert.deepEqual([kept.gpu, kept.gpuRecord, kept.warnings], [null, { on: false, applied: 'none' }, []]);
  // An install through the same plan carries the GPU next to the USB devices.
  const install = await planAppDevices(manifest(), {}, { restoring: false, gpus: async () => stateOf(amdCard), usbDevices: async () => [] });
  assert.equal(install.gpu?.render, 'renderD129');
});

// ─── Updates ──────────────────────────────────────────────

const record = (gpu?: InstallMetadata['gpu']) => ({
  containers: [
    { name: 'main', containerName: 'app-immich', type: 'oci', primary: true },
    { name: 'ml', containerName: 'app-immich-ml', type: 'oci' },
    { name: 'redis', containerName: 'app-immich-redis', type: 'oci' },
  ],
  ...(gpu ? { gpu } : {}),
}) as unknown as InstallMetadata;

test('an update sets gpu0 again on each container that asks, with the image for the GPU; an unknown GPU changes nothing', () => {
  const intel = stateOf(intelCard).chosen;
  const next = updatedAppDevices(record({ on: true, applied: 'intel' }), manifest(), 'official', intel);
  assert.deepEqual(next.containers.map((container) => [container.containerName, Object.keys(container.wanted.gpu ?? {})]),
    [['app-immich', ['gpu0']], ['app-immich-ml', ['gpu0']], ['app-immich-redis', []]]);
  assert.deepEqual([next.gpu, next.gpuPlacement], [{ on: true, applied: 'intel' }, at('intel')]);
  // The switch off: no device; the record says so.
  const off = updatedAppDevices(record({ on: false, applied: 'none' }), manifest(), 'official', intel);
  assert.deepEqual(off.containers.map((container) => container.wanted.gpu), [{}, {}, {}]);
  assert.deepEqual(off.gpuPlacement, at(null));
  // The box could not tell: the devices are left as they are, and the images and record follow what was applied.
  const unknown = updatedAppDevices(record({ on: true, applied: 'intel' }), manifest(), 'official', undefined);
  assert.ok(unknown.containers.every((container) => container.wanted.gpu === undefined));
  assert.deepEqual([unknown.gpu, unknown.gpuPlacement], [{ on: true, applied: 'intel' }, at('intel')]);
  // A release that adds gpu: turns the switch on; one that drops it takes the device and the record away.
  const added = updatedAppDevices(record(), manifest(), 'official', intel);
  assert.deepEqual(added.gpu, { on: true, applied: 'intel' });
  const dropped = updatedAppDevices(record({ on: true, applied: 'intel' }), plainManifest, 'official', intel);
  assert.deepEqual([dropped.gpu, dropped.gpuPlacement], [undefined, at(null)]);
  assert.deepEqual(dropped.containers.map((container) => container.wanted.gpu), [{}]);
});

test('an update places each container for the box\'s memory, and records the ones kept on the processor', () => {
  const intel = stateOf(intelCard).chosen;
  const small = manifest({ mlMemory: 6144 });
  // A 4 GiB box: the machine learning keeps its own image and no device; the record says so.
  const four = updatedAppDevices(record({ on: true, applied: 'intel' }), small, 'official', intel, 4096);
  assert.deepEqual([four.gpu, four.gpuPlacement], [{ on: true, applied: 'intel', held: ['ml'] }, at('intel', 'ml')]);
  assert.deepEqual(four.containers.map((container) => Object.keys(container.wanted.gpu ?? {})), [['gpu0'], [], []]);
  assert.equal(containerImage(small.containers[1], four.gpuPlacement), small.containers[1].image);
  // The box got more memory: the GPU image and the device, nothing held.
  const big = updatedAppDevices(record({ on: true, applied: 'intel', held: ['ml'] }), small, 'official', intel, 16384);
  assert.deepEqual([big.gpu, big.gpuPlacement], [{ on: true, applied: 'intel' }, at('intel')]);
  // The memory not known keeps what the record holds; the GPU not known keeps the record's images (no flip to the GPU
  // image of a container the record keeps on the processor).
  const memoryUnknown = updatedAppDevices(record({ on: true, applied: 'intel', held: ['ml'] }), small, 'official', intel, null);
  assert.deepEqual(memoryUnknown.gpuPlacement, at('intel', 'ml'));
  const gpuUnknown = updatedAppDevices(record({ on: true, applied: 'intel', held: ['ml'] }), small, 'official', undefined);
  assert.deepEqual([gpuUnknown.gpu, gpuUnknown.gpuPlacement], [{ on: true, applied: 'intel', held: ['ml'] }, at('intel', 'ml')]);
  assert.equal(containerImage(small.containers[1], gpuUnknown.gpuPlacement), small.containers[1].image);
  // A release whose container no longer asks for the GPU drops it from what is held.
  const mlOnProcessor = { ...small, containers: small.containers.map((spec) => spec.name === 'ml' ? { ...spec, gpu: undefined } : spec) };
  const gone = updatedAppDevices(record({ on: true, applied: 'intel', held: ['ml'] }), mlOnProcessor, 'official', undefined);
  assert.deepEqual(gone.gpuPlacement, at('intel'));
});

test('the updater carries the GPU: the step runs for it, the record and its rollback keep it, the gpu file runs after', async () => {
  const { readFileSync } = await import('node:fs');
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  assert.match(updater, /if \(installMeta\.lan \|\| installMeta\.usbDevices\?\.length \|\| originalInstallMeta\.gpu \|\| devices\.gpu\) \{\n\s+await transaction\.mutate\('apply-app-devices'/);
  assert.match(updater, /if \(devices\.gpu\) installMeta\.gpu = devices\.gpu;\n\s+else delete installMeta\.gpu;/);
  assert.match(updater, /runGpuSetup\(appId, manifest, devices\.gpuPlacement\.vendor\)/);
  assert.match(updater, /const image = containerImage\(spec, devices\.gpuPlacement\);[\s\S]{0,200}freezeUpdateOCIImage\(image\)/);
  // A stopped app (it stays stopped after the update): the file is left pending for the watch, never run against it.
  assert.match(updater, /if \(result\.success && setupFor\(manifest, 'gpu'\) && originalInstallMeta\.desiredState === 'stopped'\) \{\n(.*\n){3}\s+await markGpuSetupPending\(appId\)/);
  // Installed, but a later step failed before the gpu file ran: it is left pending too.
  assert.match(updater, /if \(committed && setupFor\(manifest, 'gpu'\)\) \{\n.*\n\s+await markGpuSetupPending\(appId\)/);
  // A file that fails after the update (the app still starting) is left pending: the GPU watch runs it again.
  assert.match(updater, /logOperationFailure\(`setup\/gpu\.yaml of \$\{appId\} after its update`, error\);\n\s+await markGpuSetupPending\(appId\)/);
  const provider = readFileSync(new URL('../src/lib/market/update-provider.ts', import.meta.url), 'utf8');
  assert.match(provider, /'gpu'/, 'a rollback restores the record\'s gpu key');
  // The isolated recovery copy blanks only NICs and proxies: gpu0 (required false) stays, as USB devices do.
  assert.match(provider, /if \(device\.type === 'nic' \|\| device\.type === 'proxy'\) devices\[name\] = \{ type: 'none' \};/);
});

test('the update inventory takes a release that adds gpu: with an image per vendor', () => {
  const metadata = { appId: 'fixture', lifecycleState: 'active', containers: [{ name: 'main', containerName: 'app-fixture', type: 'oci' }] } as InstallMetadata;
  const old = { metadata: { id: 'fixture' }, containers: [{ name: 'main', type: 'oci', image: 'x', volumes: [] }] } as unknown as AppManifest;
  const target = structuredClone(old);
  target.containers[0].gpu = { use: ['video'], need: 'optional' };
  const observations = {
    containers: [{ name: 'app-fixture', ownerAppId: 'fixture', state: 'Running', rootPool: 'default', oldRuntimeAvailable: true, restoreSupported: true, volumes: [] }],
    volumes: [], databases: [], pools: [{ name: 'default', availableBytes: 1000, checkpointBytes: 500, cleanupReserveBytes: 100 }],
  } as unknown as Parameters<typeof planAppUpdateInventory>[3];
  assert.doesNotThrow(() => planAppUpdateInventory(metadata, old, target, observations));
});

// ─── The switch ───────────────────────────────────────────

function switchFixture(
  gpu: InstallMetadata['gpu'], state: HostGpuState | Error, options: { required?: boolean; images?: boolean; mlMemory?: number } = {},
) {
  let saved: InstallMetadata | undefined;
  const calls: string[] = [];
  const meta = { appId: 'immich', lifecycleState: 'active', ...record(gpu) } as InstallMetadata;
  const deps: GpuSwitchDeps = {
    readMetadata: async () => structuredClone(saved ?? meta),
    saveMetadata: async (value) => { saved = structuredClone(value); calls.push(`save ${JSON.stringify(value.gpu)}`); },
    readManifest: async () => manifest(options),
    gpus: async () => { if (state instanceof Error) throw state; return state; },
    setGpuDevice: async (container, devices) => { calls.push(`device ${container} ${devices.gpu0?.source ?? 'none'}`); return true; },
    runSetup: async (_appId, _manifest, active) => { calls.push(`setup ${active ?? 'none'}`); },
  };
  return { deps, calls, get saved() { return saved; } };
}

test('the switch on plugs the GPU in, then sets the app up; off sets the app up first, then takes it out', async () => {
  const fixture = switchFixture({ on: false, applied: 'none' }, stateOf(amdCard));
  const on = await changeAppGpu('immich', true, fixture.deps);
  assert.ok('status' in on);
  assert.deepEqual(on.status, { use: ['compute', 'video'], required: false, on: true, active: true, host: { vendor: 'amd', product: 'Navi 23' }, known: true });
  assert.deepEqual(fixture.calls, [
    'device app-immich /dev/dri/renderD129', 'device app-immich-ml /dev/dri/renderD129', 'device app-immich-redis none',
    'setup amd', 'save {"on":true,"applied":"amd"}',
  ]);
  fixture.calls.length = 0;
  const off = await changeAppGpu('immich', false, fixture.deps);
  assert.ok('status' in off && !off.status.active);
  assert.deepEqual(fixture.calls, [
    'setup none', 'device app-immich none', 'device app-immich-ml none', 'device app-immich-redis none', 'save {"on":false,"applied":"none"}',
  ]);
});

test('a change of the box\'s memory moves a container to or from the GPU: an image swap through the update, the rest live', async () => {
  const small = manifest({ mlMemory: 6144 });
  // Set up on a 4 GiB box: the record holds the machine learning on the processor.
  const held: Pick<InstallMetadata, 'gpu'> = { gpu: { on: true, applied: 'intel', held: ['ml'] } };
  assert.equal(gpuChangeKind(small, held, 'intel', 4096), 'none');
  assert.equal(gpuChangeKind(small, held, 'intel', 16384), 'update', 'more memory: the OpenVINO image');
  assert.equal(gpuChangeKind(small, held, 'intel', null), 'none', 'the memory not known: nothing moves');
  assert.equal(gpuChangeKind(small, { gpu: { on: true, applied: 'intel' } }, 'intel', 4096), 'update', 'less memory: its own image');
  assert.equal(gpuChangeKind(manifest({ mlMemory: 6144, images: false }), held, 'intel', 16384), 'live', 'only the device moves');
  // The switch on a 4 GiB box: live; the machine learning gets no device, and the record holds it.
  const fixture = switchFixture({ on: false, applied: 'none' }, { ...stateOf(intelCard), memoryMiB: 4096 }, { mlMemory: 6144 });
  const on = await changeAppGpu('immich', true, fixture.deps);
  assert.ok('status' in on && on.status.active);
  assert.deepEqual(fixture.calls, [
    'device app-immich /dev/dri/renderD128', 'device app-immich-ml none', 'device app-immich-redis none',
    'setup intel', 'save {"on":true,"applied":"intel","held":["ml"]}',
  ]);
});

test('a live switch that fails part way records what it was for with the setup pending; an image change touches nothing', async () => {
  const fixture = switchFixture({ on: false, applied: 'none' }, stateOf(amdCard));
  fixture.deps.runSetup = async () => { throw new Error('the app answered 503'); };
  await assert.rejects(changeAppGpu('immich', true, fixture.deps), /503/);
  assert.deepEqual(fixture.saved?.gpu, { on: true, applied: 'amd', setupPending: true });
  assert.equal(gpuChangeKind(manifest(), fixture.saved!, 'amd'), 'live', 'the GPU watch runs it again');
  const intel = switchFixture({ on: false, applied: 'none' }, stateOf(intelCard));
  const meta = (await intel.deps.readMetadata('immich'))!;
  await assert.rejects(applyGpuLive(meta, manifest(), true, stateOf(intelCard).chosen, intel.deps, null), /would need another image/);
  assert.deepEqual([intel.calls, intel.saved], [[], undefined]);
});

test('a switch change that swaps an image goes through the update; refusals say why', async () => {
  const intel = switchFixture({ on: false, applied: 'none' }, stateOf(intelCard));
  assert.deepEqual(await changeAppGpu('immich', true, intel.deps), { update: true });
  assert.deepEqual(intel.calls, [], 'nothing changed outside the update');
  assert.equal(gpuChangeKind(manifest(), { gpu: { on: true, applied: 'intel' } }, null), 'update');
  assert.equal(gpuChangeKind(manifest({ images: false }), { gpu: { on: true, applied: 'intel' } }, null), 'live');
  assert.equal(gpuChangeKind(manifest(), { gpu: { on: true, applied: 'amd' } }, 'amd'), 'none');
  assert.equal(gpuChangeKind(manifest(), { gpu: { on: true } }, null), 'live', 'never applied yet');

  const refusal = async (fixture: ReturnType<typeof switchFixture>, on: unknown, status: number, pattern: RegExp) => {
    await assert.rejects(changeAppGpu('immich', on, fixture.deps), (error: unknown) =>
      error instanceof GpuSwitchError && error.status === status && pattern.test(error.message));
  };
  await refusal(switchFixture({ on: true, applied: 'amd' }, stateOf(amdCard)), 'yes', 400, /on is true or false/);
  await refusal(switchFixture({ on: true, applied: 'amd' }, stateOf(amdCard), { required: true }), false, 409, /needs the GPU/);
  await refusal(switchFixture({ on: false, applied: 'none' }, stateOf()), true, 409, /no GPU/);
  await refusal(switchFixture({ on: false, applied: 'none' }, new Error('down')), true, 503, /could not tell/);
  const plain = switchFixture(undefined, stateOf(amdCard));
  plain.deps.readManifest = async () => plainManifest;
  await refusal(plain, true, 400, /does not use a GPU/);
  const installing = switchFixture({ on: false }, stateOf(amdCard));
  installing.deps.readMetadata = async () => ({ appId: 'immich', lifecycleState: 'installing', ...record({ on: false }) }) as InstallMetadata;
  await refusal(installing, true, 409, /still being installed/);
  // The same state again: nothing to do, the status as it is.
  const same = switchFixture({ on: true, applied: 'amd' }, stateOf(amdCard));
  assert.ok('status' in await changeAppGpu('immich', true, same.deps));
  assert.deepEqual(same.calls, []);
});

test('the status says what the app uses: none for an app without gpu:, unknown when the box could not tell', () => {
  assert.equal(appGpuStatus(plainManifest, {}, stateOf(intelCard)), null);
  assert.deepEqual(appGpuStatus(manifest(), { gpu: { on: true, applied: 'none' } }, stateOf()),
    { use: ['compute', 'video'], required: false, on: true, active: false, host: null, known: true });
  assert.equal(appGpuStatus(manifest(), { gpu: { on: true } }, null)?.known, false);
  assert.equal(appGpuStatus(manifest(), {}, stateOf(intelCard))?.on, false, 'a record without gpu is off');
});

// ─── The watch ────────────────────────────────────────────

test('the GPU watch follows a changed GPU: live for the same images, the update once for another image, busy apps later', async () => {
  let state: HostGpuState | Error = stateOf(amdCard);
  let meta = { appId: 'immich', lifecycleState: 'active', ...record({ on: true, applied: 'amd' }) } as InstallMetadata;
  let busy = false;
  let updateResult = { success: false, error: 'pull failed' };
  const calls: string[] = [];
  const watch = createGpuWatch({
    gpus: async () => { if (state instanceof Error) throw state; return state; },
    apps: async () => [structuredClone(meta)],
    manifest: async () => manifest(),
    busy: () => busy,
    hold: (_appId, work) => work(),
    update: async (appId, on) => { calls.push(`update ${appId} ${on}`); return updateResult; },
    setGpuDevice: async (container, devices) => { calls.push(`device ${container} ${devices.gpu0?.source ?? 'none'}`); return true; },
    runSetup: async (_appId, _manifest, active) => { calls.push(`setup ${active ?? 'none'}`); },
    saveMetadata: async (value) => { meta = structuredClone(value); calls.push(`save ${value.gpu?.applied}`); },
    log: () => undefined,
  });
  // The same GPU: only the device is kept pointing at its render node.
  await watch.tick();
  assert.deepEqual(calls, ['device app-immich /dev/dri/renderD129', 'device app-immich-ml /dev/dri/renderD129', 'device app-immich-redis none']);
  // The GPU is gone: the app is set for the processor (no image changes between AMD and none).
  calls.length = 0;
  state = stateOf();
  await watch.tick();
  assert.deepEqual(calls, ['setup none', 'device app-immich none', 'device app-immich-ml none', 'device app-immich-redis none', 'save none']);
  // The box could not tell: nothing.
  calls.length = 0;
  state = new Error('down');
  await watch.tick();
  assert.deepEqual(calls, []);
  // An Intel GPU now: the ML image changes, so the update; a failure is not tried again for the same GPU.
  state = stateOf(intelCard);
  busy = true;
  await watch.tick();
  assert.deepEqual(calls, [], 'held by another operation');
  busy = false;
  await watch.tick();
  await watch.tick();
  assert.deepEqual(calls, ['update immich true']);
  // A switched-off app is left alone while nothing changes for it.
  calls.length = 0;
  meta.gpu = { on: false, applied: 'none' };
  updateResult = { success: true, error: '' };
  await watch.tick();
  assert.deepEqual(calls, ['device app-immich none', 'device app-immich-ml none', 'device app-immich-redis none']);
});

function watchFixture(
  start: InstallMetadata['gpu'], state: HostGpuState, extra: Partial<InstallMetadata> = {},
  manifestOptions: Parameters<typeof manifest>[0] = {},
) {
  let meta = { appId: 'immich', lifecycleState: 'active', ...record(start), ...extra } as InstallMetadata;
  const calls: string[] = [];
  let reads = 0;
  let setupFails = false;
  let onSecondRead: ((value: InstallMetadata) => void) | undefined;
  const watch = createGpuWatch({
    gpus: async () => state,
    apps: async () => {
      reads++;
      if (reads === 2) onSecondRead?.(meta);
      return [structuredClone(meta)];
    },
    manifest: async () => manifest(manifestOptions),
    busy: () => false,
    hold: (_appId, work) => work(),
    update: async (appId, on) => { calls.push(`update ${appId} ${on}`); return { success: true }; },
    setGpuDevice: async (container, devices) => { calls.push(`device ${container} ${devices.gpu0?.source ?? 'none'}`); return false; },
    runSetup: async (_appId, _manifest, active) => {
      calls.push(`setup ${active ?? 'none'}`);
      if (setupFails) throw new Error('the app refused the setup account');
    },
    saveMetadata: async (value) => { meta = structuredClone(value); calls.push(`save ${JSON.stringify(value.gpu)}`); },
    log: () => undefined,
  });
  return {
    watch, calls, get meta() { return meta; }, set meta(value) { meta = value; },
    failSetup(value: boolean) { setupFails = value; },
    beforeUpdate(change: (value: InstallMetadata) => void) { onSecondRead = change; },
  };
}

test('the GPU watch follows the box\'s memory: a held container gets no device; one the GPU now fits moves to it', async () => {
  const four = { ...stateOf(intelCard), memoryMiB: 4096 };
  const held = { on: true, applied: 'intel', held: ['ml'] } as const;
  // Still too little memory: the machine learning keeps no device.
  const steady = watchFixture({ ...held, held: ['ml'] }, four, {}, { mlMemory: 6144 });
  await steady.watch.tick();
  assert.deepEqual(steady.calls, ['device app-immich /dev/dri/renderD128', 'device app-immich-ml none', 'device app-immich-redis none']);
  // More memory: its GPU image, through the update.
  const bigger = watchFixture({ ...held, held: ['ml'] }, { ...four, memoryMiB: 16384 }, {}, { mlMemory: 6144 });
  await bigger.watch.tick();
  assert.deepEqual(bigger.calls, ['update immich true']);
  // No image of its own for the GPU: the device follows live, and the record holds nothing any more.
  const live = watchFixture({ ...held, held: ['ml'] }, { ...four, memoryMiB: 16384 }, {}, { mlMemory: 6144, images: false });
  await live.watch.tick();
  assert.deepEqual(live.calls, [
    'device app-immich /dev/dri/renderD128', 'device app-immich-ml /dev/dri/renderD128', 'device app-immich-redis none',
    'setup intel', 'save {"on":true,"applied":"intel"}',
  ]);
});

test('the GPU watch tries an update that could not start again on the next pass; only one that started and failed is left', async () => {
  // AMD applied, an Intel GPU now: the ML image changes, so the update. Another app's update holds the queue first.
  let meta = { appId: 'immich', lifecycleState: 'active', ...record({ on: true, applied: 'amd' }) } as InstallMetadata;
  const outcomes: Array<() => Promise<GpuWatchUpdateResult>> = [
    async () => { throw Object.assign(new Error('Another app update is running; try again when it finishes'), { code: 'operation_in_progress' }); },
    async () => { throw new AppLifecycleBusyError(new Error('held')); },
    async () => { throw new AppLifecycleAdmissionError('A System update owns the platform lifecycle; complete its update or recovery first'); },
    async () => ({ success: false, error: 'busy', errorCode: 'operation_in_progress' }),
    async () => ({ success: false, error: 'pull failed', operationId: 'op-1', errorCode: 'image-download-failed' }),
  ];
  const calls: string[] = [];
  const logs: string[] = [];
  const watch = createGpuWatch({
    gpus: async () => stateOf(intelCard),
    apps: async () => [structuredClone(meta)],
    manifest: async () => manifest(),
    busy: () => false,
    hold: (_appId, work) => work(),
    update: async (appId, on) => { calls.push(`update ${appId} ${on}`); return outcomes.shift()!(); },
    setGpuDevice: async () => false,
    runSetup: async () => undefined,
    saveMetadata: async (value) => { meta = structuredClone(value); },
    log: (message) => logs.push(message),
  });
  for (let pass = 0; pass < 4; pass++) await watch.tick();
  assert.equal(calls.length, 4, 'each pass tries again while the update could not start');
  assert.ok(!logs.some((line) => /not tried again/.test(line)), logs.join('\n'));
  // The fifth started (a journal operation) and failed: left for this GPU.
  await watch.tick();
  await watch.tick();
  assert.equal(calls.length, 5);
  assert.ok(logs.some((line) => /not tried again for this GPU\): pull failed/.test(line)), logs.join('\n'));
  // A recovery that failed has its operation: a real failure, never "not started".
  assert.equal(gpuUpdateNotStarted({ result: { success: false, errorCode: 'recovery_required', operationId: 'op-2' } }), false);
  assert.equal(gpuUpdateNotStarted({ result: { success: false, errorCode: 'recovery_required' } }), true);
  assert.equal(gpuUpdateNotStarted({ error: new Error('pull failed') }), false);
});

test('the GPU watch reads the switch again just before an update: one the owner turned off meanwhile is not turned back on', async () => {
  // Listed on (AMD applied, an Intel GPU now: the ML image changes); the owner turns it off before the update starts.
  const fixture = watchFixture({ on: true, applied: 'amd' }, stateOf(intelCard));
  fixture.beforeUpdate((value) => { value.gpu = { on: false, applied: 'none' }; });
  await fixture.watch.tick();
  assert.ok(!fixture.calls.some((call) => call.startsWith('update')), fixture.calls.join('; '));
  // Unchanged, the update runs with the switch as it is.
  const unchanged = watchFixture({ on: true, applied: 'amd' }, stateOf(intelCard));
  await unchanged.watch.tick();
  assert.deepEqual(unchanged.calls, ['update immich true']);
});

test('a setup file that keeps failing is run three times in a row, then left until the switch or a restart', async () => {
  const fixture = watchFixture({ on: true, applied: 'intel', setupPending: true }, stateOf(intelCard));
  fixture.failSetup(true);
  for (let pass = 0; pass < 5; pass++) await fixture.watch.tick();
  assert.equal(fixture.calls.filter((call) => call === 'setup intel').length, 3);
  assert.deepEqual(fixture.meta.gpu, { on: true, applied: 'intel', setupPending: true }, 'still pending');
  // Set up by other means (the owner's switch): the count starts again for a later pending file.
  fixture.meta = { ...fixture.meta, gpu: { on: true, applied: 'intel' } };
  await fixture.watch.tick();
  fixture.meta = { ...fixture.meta, gpu: { on: true, applied: 'intel', setupPending: true } };
  fixture.failSetup(false);
  fixture.calls.length = 0;
  await fixture.watch.tick();
  assert.ok(fixture.calls.includes('setup intel'), fixture.calls.join('; '));
  assert.deepEqual(fixture.meta.gpu, { on: true, applied: 'intel' });
});

test('a pending setup runs once the app runs; a stopped app only has its devices kept in line', async () => {
  const fixture = watchFixture({ on: true, applied: 'amd', setupPending: true }, stateOf(amdCard), { desiredState: 'stopped' });
  assert.equal(gpuChangeKind(manifest(), fixture.meta, 'amd'), 'live', 'a pending setup is a live change');
  await fixture.watch.tick();
  assert.deepEqual(fixture.calls, ['device app-immich /dev/dri/renderD129', 'device app-immich-ml /dev/dri/renderD129', 'device app-immich-redis none']);
  fixture.calls.length = 0;
  fixture.meta = { ...fixture.meta, desiredState: 'running' };
  await fixture.watch.tick();
  assert.deepEqual(fixture.calls, [
    'device app-immich /dev/dri/renderD129', 'device app-immich-ml /dev/dri/renderD129', 'device app-immich-redis none',
    'setup amd', 'save {"on":true,"applied":"amd"}',
  ]);
  assert.equal(gpuChangeKind(manifest(), fixture.meta, 'amd'), 'none');
});

test('the switch of a stopped app sets its devices and leaves the setup file pending, never a 500', async () => {
  const fixture = switchFixture({ on: false, applied: 'none' }, stateOf(amdCard));
  const deps = { ...fixture.deps, readMetadata: async (appId: string) => {
    const value = await fixture.deps.readMetadata(appId);
    return value && { ...value, desiredState: 'stopped' as const };
  } };
  const on = await changeAppGpu('immich', true, deps);
  assert.ok('status' in on && on.status.active);
  assert.deepEqual(fixture.calls, [
    'device app-immich /dev/dri/renderD129', 'device app-immich-ml /dev/dri/renderD129', 'device app-immich-redis none',
    'save {"on":true,"applied":"amd","setupPending":true}',
  ]);
});

test('kept images keep their GPU in the record; a restored database gets the setup file again; a release without gpu: tells the app first', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (path: string) => readFileSync(new URL(`../src/lib/${path}`, import.meta.url), 'utf8');
  const engine = read('market/engine.ts');
  assert.match(engine, /const kept = restoreOptions\?\.keptImageGpu && \(restoreOptions\.runtimeImages \|\| restoreOptions\.retainedRuntimes\)\n\s+\? restoreOptions\.keptImageGpu : undefined;\n\s+return kept \? \{ on: devicePlan\.gpuRecord\.on, \.\.\.gpuPlacementRecord\(recordedGpuPlacement\(\{ gpu: kept \}\)\) \} : devicePlan\.gpuRecord;/);
  // The kept placement decides the devices too: a container the kept record holds on the processor gets none.
  assert.match(engine, /gpuDevicesFor\(containerSpec, devicePlan\.gpu \?\? null, recordedGpuPlacement\(\{ gpu: gpuRecord \}\)\.held\)/);
  assert.match(engine, /gpu: \{ \.\.\.gpuRecord, \.\.\.\(gpuSetupFailed \? \{ setupPending: true as const \} : \{\}\) \}/);
  assert.match(read('backup/app-restore.ts'), /keptImageGpu: \{ applied: backedUpGpu\?\.applied, held: backedUpGpu\?\.held \}/);
  assert.match(read('backup/app-restore.ts'), /if \(postInstallOwnDatabaseRestore\) \{\n.*\n\s+await rerunGpuSetupAfterRestore\(appId, manifest\)/);
  assert.match(read('admission/retained-data.ts'), /keptImageGpu: \{ applied: metadata\.gpu\?\.applied, held: metadata\.gpu\?\.held \}/);
  // What a backed-up or kept record says, checked: a vendor and the names of held containers, or none.
  assert.deepEqual(gpuPlacementRecord(recordedGpuPlacement({ gpu: { applied: 'intel', held: ['ml', 3] } })), { applied: 'intel', held: ['ml'] });
  assert.deepEqual(gpuPlacementRecord(recordedGpuPlacement({ gpu: { applied: 'none', held: ['ml'] } })), { applied: 'none' });
  assert.deepEqual(gpuPlacementRecord(recordedGpuPlacement({ gpu: { applied: 'nvidia', held: 'ml' } })), { applied: 'none' });
  assert.deepEqual(gpuPlacementRecord(recordedGpuPlacement(null)), { applied: 'none' });
  const updater = read('market/updater.ts');
  assert.match(updater, /if \(!appUsesGpu\(manifest\) && appUsesGpu\(preflight\.old\) && appliedGpu\(originalInstallMeta\) !== null/);
  assert.match(updater, /await runGpuSetup\(appId, preflight\.old, null\)/);
  assert.match(updater, /if \(!committed && !recoveryFailed\) await restoreDroppedGpuSetup\(\);/);
  // Undone, but the app only starts again in the background: the file is left pending for the watch.
  assert.match(updater, /if \(startsAgain && gpuDroppedFrom\) \{\n.*\n\s+await markGpuSetupPending\(appId\)/);
  // A restore from an Intel box onto one without a GPU: the record says Intel's images, so the watch swaps them.
  assert.equal(gpuChangeKind(manifest({ images: true }), { gpu: { on: true, applied: 'intel' } }, null), 'update');
  // The same images (an app without gpu.images): the setup file runs again live.
  assert.equal(gpuChangeKind(manifest(), { gpu: { on: true, applied: 'amd' } }, null), 'live');
  // A restore from a 4 GiB Intel box onto a bigger one: the kept machine-learning image is the processor's; swapped.
  assert.equal(gpuChangeKind(manifest({ mlMemory: 6144 }), { gpu: { on: true, applied: 'intel', held: ['ml'] } }, 'intel', 16384), 'update');
});

test('an app added by its link names every image it may run, a sidecar\'s image for a GPU too', async () => {
  const { readFileSync } = await import('node:fs');
  const ml = `ghcr.io/example/ml${PIN}`;
  const manifest = appFixture({
    gpu: { use: ['video'] },
    sidecars: [{ name: 'ml', image: ml, gpu: { use: ['compute'], images: { intel: OPENVINO } } }],
    requires: { youeye: '>=0.6.22' },
  });
  const app = directMarketAppToMarketApp({ sourceId: 'direct-example', manifestUrl: 'https://apps.example.org/demo/youeye-app.yaml',
    manifestDigest: 'a'.repeat(64), manifest } as Parameters<typeof directMarketAppToMarketApp>[0]);
  assert.deepEqual([...app.images!].sort(), [manifest.containers.find((spec) => spec.primary)!.image, ml, OPENVINO].sort());
  const route = readFileSync(new URL('../src/app/api/market/add/preview/route.ts', import.meta.url), 'utf8');
  assert.match(route, /\.\.\.Object\.values\(container\.gpu\?\.images \?\? \{\}\)/, 'the link preview lists them too');
});
