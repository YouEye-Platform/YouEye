import {
  ensureHomeNetwork, homeNetworkRefusal, homeNetworkUnavailable, installJoinsHomeNetwork, isLanHwaddr, isPrimaryContainer, recordJoinsHomeNetwork, isLanNic, lanNicDevice, LAN_DEVICE, newLanHwaddr, readLanParent,
  type LanParent,
} from './home-network';
import {
  isUsbDevice, listHostUsbDevices, parseUsbAssignments, resolveUsbPicks, usbDevicesFor, usbSlots, assignmentPresent,
  type HostUsbDevice, type UsbSlot,
} from './usb-devices';
import type { AppManifest, InstallConfig, InstallMetadata, UsbAssignment } from './types';
import { appNetworkDns, lanDnsRawLxc } from './home-network-dns';
import {
  appNeedsGpu, appUsesGpu, GPU_DEVICE, gpuDevicesFor, gpuPlacement, gpuPlacementRecord, isGpuDevice, readHostGpus,
  recordedGpuPlacement, type GpuPlacement, type HostGpuState,
} from './gpu';

/**
 * What an install, a restore or a settings change does with an app's home network NIC, USB devices and GPU:
 * decided before anything is created, so a refusal (a Wi-Fi box asked to join, a USB device no longer plugged in, an
 * app that needs a GPU on a box without one) changes nothing.
 */
export interface AppDevicePlan {
  slots: UsbSlot[];
  usb: UsbAssignment[];
  /** The GPU the app uses from the start (null: none); only for a manifest with `gpu:`. */
  gpu?: HostGpuState['chosen'];
  /** What install.json keeps (only for a manifest with `gpu:`). */
  gpuRecord?: InstallMetadata['gpu'];
  /** Set when the app joins the home network. */
  lan?: { parent: LanParent; hwaddr: string };
  /** What install.json keeps (only for a manifest with `lan:`). */
  lanRecord?: InstallMetadata['lan'];
  /** For the install's progress: a restored device not plugged in, a restore on a box with no wired network. */
  warnings: string[];
}

export interface DevicePlanDeps {
  lanParent?: () => Promise<LanParent>;
  usbDevices?: () => Promise<HostUsbDevice[]>;
  gpus?: () => Promise<HostGpuState>;
}

/** An install the GPU decides against: the app needs one the box does not have, or the owner's choice is not possible. */
export class GpuRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GpuRefusedError';
  }
}

/**
 * The GPU part of the plan. `on` is the owner's switch (`config.gpu`, on by default); the app uses the GPU from the
 * start when the switch is on and the box has one. An install of an app that needs a GPU (`need: required`) is refused
 * without one, and so is the switch turned on explicitly on a box without one. A restore (`config.restoredGpu` or
 * `restoring`) is never refused: on a box without a GPU the app comes back using the processor (its `gpu` setup file
 * says so to the app), with the switch as it was, so a GPU added later is used.
 */
export async function planAppGpu(
  manifest: Pick<AppManifest, 'containers' | 'metadata'>,
  config: Pick<InstallConfig, 'gpu' | 'restoredGpu'>,
  options: { restoring: boolean; gpus?: () => Promise<HostGpuState> },
): Promise<Pick<AppDevicePlan, 'gpu' | 'gpuRecord'> & { warning?: string }> {
  const name = manifest.metadata.name;
  if (!appUsesGpu(manifest)) {
    if (config.gpu === true) throw new GpuRefusedError(`${name} does not use a GPU`);
    return {};
  }
  let state: HostGpuState | null = null;
  try {
    state = await (options.gpus ?? (() => readHostGpus()))();
  } catch {
    state = null;
  }
  const chosen = state?.chosen ?? null;
  const restoring = options.restoring || config.restoredGpu !== undefined;
  const on = (restoring ? config.restoredGpu ?? config.gpu : config.gpu) ?? true;
  if (!restoring) {
    if (appNeedsGpu(manifest)) {
      if (!state) throw new GpuRefusedError(`The box could not tell whether it has a GPU, which ${name} needs; try again in a moment`);
      if (!chosen) throw new GpuRefusedError(`${name} needs a GPU (AMD or Intel), and this box has none`);
      if (!on) throw new GpuRefusedError(`${name} needs the GPU: it can't be installed with the GPU off`);
    }
    if (config.gpu === true && !chosen) {
      throw new GpuRefusedError(state ? 'This box has no GPU (AMD or Intel)' : 'The box could not tell whether it has a GPU; try again in a moment');
    }
  }
  const active = on ? chosen : null;
  const warning = !restoring || !on || chosen ? undefined
    : state ? `This box has no GPU: ${name} uses the processor.`
      : `The box could not tell whether it has a GPU: ${name} uses the processor for now.`;
  const placement = gpuPlacement(manifest, active?.vendor ?? null, state?.memoryMiB ?? null);
  return { gpu: active, gpuRecord: { on, ...gpuPlacementRecord(placement) }, ...(warning ? { warning } : {}) };
}

/**
 * The plan for an install. `restoring`: the choices come from a backed-up (or retained) record, so nothing is refused:
 * a device that is gone or a box that is not wired is a warning, and the app comes back without it.
 */
export async function planAppDevices(
  manifest: Pick<AppManifest, 'lan' | 'sso' | 'credentials' | 'publicAccess' | 'env_mapping' | 'containers' | 'metadata'>,
  config: Pick<InstallConfig, 'joinHomeNetwork' | 'usb' | 'sourceId' | 'restoredLanHwaddr' | 'restoredUsbDevices' | 'gpu' | 'restoredGpu'>,
  options: { restoring: boolean; retainedHwaddr?: string } & DevicePlanDeps,
): Promise<AppDevicePlan> {
  const slots = usbSlots(manifest);
  const warnings: string[] = [];
  const { warning: gpuWarning, ...gpu } = await planAppGpu(manifest, config, { restoring: options.restoring, gpus: options.gpus });
  if (gpuWarning) warnings.push(gpuWarning);
  const plan = await planUsbAndLan(manifest, config, options, slots, warnings);
  return { ...plan, ...gpu };
}

async function planUsbAndLan(
  manifest: Pick<AppManifest, 'lan' | 'sso' | 'credentials' | 'publicAccess' | 'env_mapping' | 'containers' | 'metadata'>,
  config: Pick<InstallConfig, 'joinHomeNetwork' | 'usb' | 'sourceId' | 'restoredLanHwaddr' | 'restoredUsbDevices'>,
  options: { restoring: boolean; retainedHwaddr?: string } & DevicePlanDeps,
  slots: UsbSlot[],
  warnings: string[],
): Promise<AppDevicePlan> {
  let usb: UsbAssignment[] = [];
  if (config.restoredUsbDevices !== undefined) {
    usb = parseUsbAssignments(config.restoredUsbDevices, slots);
    if (usb.length > 0) {
      const devices = await (options.usbDevices ?? listHostUsbDevices)().catch(() => [] as HostUsbDevice[]);
      for (const assignment of usb) {
        if (!assignmentPresent(assignment, devices)) {
          warnings.push(`${assignment.product || 'The USB device'} for ${slotLabel(slots, assignment)} is not plugged in: `
            + `${manifest.metadata.name} starts without it. Plug it in, or pick another in the app's settings.`);
        }
      }
    }
  } else if (config.usb && Object.values(config.usb).some((value) => value)) {
    if (slots.length === 0) throw new Error(`${manifest.metadata.name} takes no USB devices`);
    usb = resolveUsbPicks(slots, config.usb, await (options.usbDevices ?? listHostUsbDevices)());
  } else if (config.usb !== undefined) {
    resolveUsbPicks(slots, config.usb, []);
  }

  if (!manifest.lan) return { slots, usb, warnings };
  const keptHwaddr = isLanHwaddr(config.restoredLanHwaddr) ? config.restoredLanHwaddr
    : isLanHwaddr(options.retainedHwaddr) ? options.retainedHwaddr : undefined;
  if (!installJoinsHomeNetwork(manifest, config)) {
    return { slots, usb, warnings, lanRecord: { enabled: false, ...(keptHwaddr ? { hwaddr: keptHwaddr } : {}) } };
  }
  const parent = await (options.lanParent ?? readLanParent)();
  if (parent.kind !== 'wired') {
    const refusal = homeNetworkUnavailable(parent);
    if (config.joinHomeNetwork === true && !options.restoring) throw refusal;
    warnings.push(`${refusal.message} ${manifest.metadata.name} was installed without joining it.`);
    return { slots, usb, warnings, lanRecord: { enabled: false, ...(keptHwaddr ? { hwaddr: keptHwaddr } : {}) } };
  }
  const hwaddr = keptHwaddr ?? newLanHwaddr();
  return { slots, usb, warnings, lan: { parent, hwaddr }, lanRecord: { enabled: true, hwaddr } };
}

function slotLabel(slots: UsbSlot[], assignment: UsbAssignment): string {
  return slots.find((slot) => slot.name === assignment.name)?.label ?? assignment.name;
}

type Devices = Record<string, Record<string, string>>;
type IncusEnvelope<T> = { type?: string; status_code?: number; error_code?: number; error?: string; operation?: string; metadata?: T };
export interface DeviceDeps {
  incus<T>(method: string, path: string, body?: unknown): Promise<IncusEnvelope<T>>;
  wait(operation: string): Promise<void>;
}

async function serverDeviceDeps(): Promise<DeviceDeps> {
  const { incusRequest } = await import('@/lib/incus/server');
  const { waitForIncusOperation } = await import('@/lib/incus/operations');
  return { incus: (method, path, body) => incusRequest(method, path, body) as never, wait: async (operation) => { await waitForIncusOperation(operation, 120); } };
}

/**
 * Make the container's home network NIC, USB devices and GPU what `wanted` says, leaving every other device as it is:
 * a full PUT (Incus merges a PATCH's devices, so a device left out would stay), then a read-back. Returns true when
 * something changed. `wanted.usb`: the container's USB devices (`usbDevicesFor`); `wanted.lan`: its `lan0`, or
 * null for none; `wanted.gpu`: its `gpu0` (`gpuDevicesFor`, `{}` for none), or left out to keep it as it is. With
 * `lan0` comes the hook that keeps the router's DNS server out of its resolv.conf (`home-network-dns.ts`), with its
 * own app network's server; without `lan0`, no hook.
 */
export async function applyContainerDevices(
  containerName: string,
  wanted: { usb: Devices; lan: Record<string, string> | null; gpu?: Devices },
  deps?: DeviceDeps,
): Promise<boolean> {
  const call = deps ?? await serverDeviceDeps();
  const path = `/1.0/instances/${encodeURIComponent(containerName)}`;
  const current = await call.incus<Record<string, unknown> & { devices?: Devices; config?: Record<string, string> }>('GET', path);
  if (current.type === 'error' || !current.metadata) throw new Error(`${containerName} could not be read: ${current.error || 'Incus refused'}`);
  const before = current.metadata.devices ?? {};
  const devices: Devices = {};
  for (const [name, device] of Object.entries(before)) {
    if (isUsbDevice(name, device) || isLanNic(name, device)) continue;
    if (isGpuDevice(name, device) && wanted.gpu) continue;
    if (name === LAN_DEVICE || /^usb-/.test(name) || (name === GPU_DEVICE && !isGpuDevice(name, device))) {
      throw new Error(`${containerName} has a device named ${name} that YouEye did not make; it is left as it is`);
    }
    devices[name] = device;
  }
  Object.assign(devices, wanted.usb);
  if (wanted.lan) devices[LAN_DEVICE] = wanted.lan;
  if (wanted.gpu) Object.assign(devices, wanted.gpu);
  const config = { ...(current.metadata.config ?? {}) };
  // Only with eth0 on a YouEye app network (as every app container is); otherwise raw.lxc stays as it is.
  const dns = wanted.lan ? await appNetworkDns(devices, call.incus) : null;
  const rawLxc = wanted.lan && !dns ? config['raw.lxc'] ?? '' : lanDnsRawLxc(config['raw.lxc'], dns);
  const rawChanged = rawLxc !== (config['raw.lxc'] ?? '');
  if (rawLxc) config['raw.lxc'] = rawLxc;
  else delete config['raw.lxc'];
  if (!rawChanged && JSON.stringify(sorted(devices)) === JSON.stringify(sorted(before))) return false;
  const put = await call.incus('PUT', path, { ...current.metadata, config, devices });
  if (put.type === 'error') throw new Error(`The devices of ${containerName} could not be changed: ${put.error || 'Incus refused'}`);
  if (put.type === 'async' && put.operation) await call.wait(put.operation);
  const readBack = await call.incus<{ devices?: Devices; config?: Record<string, string> }>('GET', path);
  if (readBack.type === 'error' || JSON.stringify(sorted(readBack.metadata?.devices ?? {})) !== JSON.stringify(sorted(devices))
    || (readBack.metadata?.config?.['raw.lxc'] ?? '') !== rawLxc) {
    throw new Error(`The devices of ${containerName} did not read back as set`);
  }
  return true;
}

function sorted(devices: Devices): Array<[string, Array<[string, string]>]> {
  return Object.keys(devices).sort().map((name) => [name, Object.entries(devices[name]).sort(([a], [b]) => a.localeCompare(b))]);
}

/**
 * The container's wanted devices from a plan (or a record): its USB devices, `lan0` on the app's own container, and
 * `gpu0` where its manifest says `gpu:` and the app uses the GPU (`gpu`: the container's devices from
 * `gpuDevicesFor`; left out, the GPU device is kept as it is).
 */
export function wantedDevices(
  containerSpecName: string, primary: boolean, slots: UsbSlot[], usb: UsbAssignment[], lanHwaddr: string | undefined,
  gpu?: Devices,
): { usb: Devices; lan: Record<string, string> | null; gpu?: Devices } {
  return {
    usb: usbDevicesFor(containerSpecName, slots, usb),
    lan: primary && lanHwaddr ? lanNicDevice(lanHwaddr) : null,
    ...(gpu ? { gpu } : {}),
  };
}

/**
 * An app update: the rebuild keeps the container's devices, so the new release's devices are set again
 * before it starts. A USB slot the release dropped (or whose kind changed) loses its device; a moved `path` moves; the
 * home network NIC stays only while the release still asks for it (`lan:`) and still has a sign-in of its own (a
 * release that dropped its own sign-in leaves the home network, which it would otherwise reach past the YouEye gate).
 * The GPU follows the release's `gpu:` and the owner's switch; a release that adds `gpu:` turns the switch on where the
 * box has a GPU (`hostGpu`: the box's GPU, null for none, undefined when the box could not tell: then the GPU device,
 * record and images stay as they are). Nothing changes for an app without any of them. A rollback puts the old devices
 * and record back.
 */
export function updatedAppDevices(
  meta: Pick<InstallMetadata, 'containers' | 'lan' | 'usbDevices' | 'gpu'>, manifest: Parameters<typeof homeNetworkRefusal>[0],
  sourceId: string | undefined,
  hostGpu?: HostGpuState['chosen'],
  memoryMiB: number | null = null,
): {
  containers: Array<{ containerName: string; wanted: ReturnType<typeof wantedDevices> }>;
  lan: InstallMetadata['lan'];
  usbDevices: UsbAssignment[] | undefined;
  gpu: InstallMetadata['gpu'];
  /** The GPU the release's images are chosen for, and the containers on the processor for lack of memory. */
  gpuPlacement: GpuPlacement;
} {
  const slots = usbSlots(manifest);
  const usb = parseUsbAssignments(meta.usbDevices, slots);
  const stays = recordJoinsHomeNetwork(meta) && Boolean(manifest.lan) && !homeNetworkRefusal(manifest, sourceId);
  const hwaddr = isLanHwaddr(meta.lan?.hwaddr) ? meta.lan.hwaddr : undefined;
  const usesGpu = appUsesGpu(manifest);
  const known = hostGpu !== undefined;
  // A release that adds `gpu:` turns the switch on.
  const gpuOn = usesGpu && (meta.gpu?.on ?? true);
  const active = known && gpuOn ? hostGpu ?? null : null;
  const recorded = recordedGpuPlacement(meta);
  // The box's GPU known: the release's containers placed for it (an unknown memory keeps them where they are); not
  // known: the record's placement, for the release's containers.
  const placement: GpuPlacement = !usesGpu ? { vendor: null, held: [] }
    : known ? gpuPlacement(manifest, active?.vendor ?? null, memoryMiB, recorded)
      : { vendor: recorded.vendor, held: recorded.held.filter((name) => manifest.containers.some((spec) => spec.name === name && spec.gpu)) };
  const gpuRecord: InstallMetadata['gpu'] = !usesGpu ? undefined
    : known ? { on: gpuOn, ...gpuPlacementRecord(placement) }
      : { on: gpuOn, applied: meta.gpu?.applied ?? 'none', ...(placement.held.length ? { held: [...placement.held] } : {}) };
  const containers = meta.containers
    .filter((container) => container.type === 'oci' && manifest.containers.some((spec) => spec.name === container.name))
    .map((container) => ({
      containerName: container.containerName,
      wanted: wantedDevices(container.name, isPrimaryContainer(meta, container), slots, usb, stays ? hwaddr : undefined,
        known || !usesGpu ? gpuDevicesFor(manifest.containers.find((spec) => spec.name === container.name), active, placement.held) : undefined),
    }));
  return {
    containers,
    // The MAC is kept when it leaves, so turning it on again gives the app its old address.
    lan: meta.lan ? { enabled: stays, ...(hwaddr ? { hwaddr } : {}) } : undefined,
    usbDevices: usb.length ? usb : undefined,
    gpu: gpuRecord,
    gpuPlacement: placement,
  };
}

/** `yelan` on the wired interface, then the app's container joins it (the caller restarts it). */
export async function joinHomeNetworkDevice(containerName: string, lan: NonNullable<AppDevicePlan['lan']>, deps?: DeviceDeps): Promise<void> {
  await ensureHomeNetwork(lan.parent, deps ? (method, path, body) => deps.incus(method, path, body) : undefined);
  const call = deps ?? await serverDeviceDeps();
  const path = `/1.0/instances/${encodeURIComponent(containerName)}`;
  const current = await call.incus<{ devices?: Devices }>('GET', path);
  if (current.type === 'error' || !current.metadata) throw new Error(`${containerName} could not be read: ${current.error || 'Incus refused'}`);
  const usb = Object.fromEntries(Object.entries(current.metadata.devices ?? {}).filter(([name, device]) => isUsbDevice(name, device)));
  await applyContainerDevices(containerName, { usb, lan: lanNicDevice(lan.hwaddr) }, call);
}

/**
 * The address the app has on the home network, as the container reports it (the household router gave it; Incus
 * holds no lease for it). For the app's page only: never used to route.
 */
export async function homeNetworkAddress(containerName: string, deps?: Pick<DeviceDeps, 'incus'>): Promise<string | null> {
  const call = deps ?? await serverDeviceDeps();
  const state = await call.incus<{ network?: Record<string, { addresses?: Array<{ family?: string; address?: string; scope?: string }> }> }>(
    'GET', `/1.0/instances/${encodeURIComponent(containerName)}/state`);
  if (state.type === 'error') return null;
  const address = state.metadata?.network?.[LAN_DEVICE]?.addresses?.find((entry) => entry.family === 'inet' && entry.scope === 'global')?.address;
  return address && /^(\d{1,3}\.){3}\d{1,3}$/.test(address) ? address : null;
}
