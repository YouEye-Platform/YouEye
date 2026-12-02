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

/**
 * What an install, a restore or a settings change does with an app's home network NIC and USB devices:
 * decided before anything is created, so a refusal (a Wi-Fi box asked to join, a USB device no longer plugged in)
 * changes nothing.
 */
export interface AppDevicePlan {
  slots: UsbSlot[];
  usb: UsbAssignment[];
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
}

/**
 * The plan for an install. `restoring`: the choices come from a backed-up (or retained) record, so nothing is refused:
 * a device that is gone or a box that is not wired is a warning, and the app comes back without it.
 */
export async function planAppDevices(
  manifest: Pick<AppManifest, 'lan' | 'sso' | 'credentials' | 'publicAccess' | 'env_mapping' | 'containers' | 'metadata'>,
  config: Pick<InstallConfig, 'joinHomeNetwork' | 'usb' | 'sourceId' | 'restoredLanHwaddr' | 'restoredUsbDevices'>,
  options: { restoring: boolean; retainedHwaddr?: string } & DevicePlanDeps,
): Promise<AppDevicePlan> {
  const slots = usbSlots(manifest);
  const warnings: string[] = [];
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
  const { waitForIncusOperation } = await import('@/lib/infrastructure/oci-deployer');
  return { incus: (method, path, body) => incusRequest(method, path, body) as never, wait: (operation) => waitForIncusOperation(operation, 120) };
}

/**
 * Make the container's home network NIC and USB devices what `wanted` says, leaving every other device as it is:
 * a full PUT (Incus merges a PATCH's devices, so a device left out would stay), then a read-back. Returns true when
 * something changed. `wanted.usb`: the container's USB devices (`usbDevicesFor`); `wanted.lan`: its `lan0`, or
 * null for none. With `lan0` comes the hook that keeps the router's DNS server out of its resolv.conf
 * (`home-network-dns.ts`), with its own app network's server; without `lan0`, no hook.
 */
export async function applyContainerDevices(
  containerName: string,
  wanted: { usb: Devices; lan: Record<string, string> | null },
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
    if (name === LAN_DEVICE || /^usb-/.test(name)) {
      throw new Error(`${containerName} has a device named ${name} that YouEye did not make; it is left as it is`);
    }
    devices[name] = device;
  }
  Object.assign(devices, wanted.usb);
  if (wanted.lan) devices[LAN_DEVICE] = wanted.lan;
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

/** The container's wanted devices from a plan (or a record): its USB devices, and `lan0` on the app's own container. */
export function wantedDevices(
  containerSpecName: string, primary: boolean, slots: UsbSlot[], usb: UsbAssignment[], lanHwaddr: string | undefined,
): { usb: Devices; lan: Record<string, string> | null } {
  return { usb: usbDevicesFor(containerSpecName, slots, usb), lan: primary && lanHwaddr ? lanNicDevice(lanHwaddr) : null };
}

/**
 * An app update: the rebuild keeps the container's devices, so the new release's devices are set again
 * before it starts. A USB slot the release dropped (or whose kind changed) loses its device; a moved `path` moves; the
 * home network NIC stays only while the release still asks for it (`lan:`) and still has a sign-in of its own (a
 * release that dropped its own sign-in leaves the home network, which it would otherwise reach past the YouEye gate).
 * Nothing changes for an app without either. A rollback puts the old devices and record back.
 */
export function updatedAppDevices(
  meta: Pick<InstallMetadata, 'containers' | 'lan' | 'usbDevices'>, manifest: Parameters<typeof homeNetworkRefusal>[0],
  sourceId: string | undefined,
): {
  containers: Array<{ containerName: string; wanted: ReturnType<typeof wantedDevices> }>;
  lan: InstallMetadata['lan'];
  usbDevices: UsbAssignment[] | undefined;
} {
  const slots = usbSlots(manifest);
  const usb = parseUsbAssignments(meta.usbDevices, slots);
  const stays = recordJoinsHomeNetwork(meta) && Boolean(manifest.lan) && !homeNetworkRefusal(manifest, sourceId);
  const hwaddr = isLanHwaddr(meta.lan?.hwaddr) ? meta.lan.hwaddr : undefined;
  const containers = meta.containers
    .filter((container) => container.type === 'oci' && manifest.containers.some((spec) => spec.name === container.name))
    .map((container) => ({
      containerName: container.containerName,
      wanted: wantedDevices(container.name, isPrimaryContainer(meta, container), slots, usb, stays ? hwaddr : undefined),
    }));
  return {
    containers,
    // The MAC is kept when it leaves, so turning it on again gives the app its old address.
    lan: meta.lan ? { enabled: stays, ...(hwaddr ? { hwaddr } : {}) } : undefined,
    usbDevices: usb.length ? usb : undefined,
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
