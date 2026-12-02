import { applyContainerDevices, homeNetworkAddress, wantedDevices } from './app-devices';
import {
  ensureHomeNetwork, homeNetworkRefusal, homeNetworkRefused, homeNetworkUnavailable, isLanHwaddr, isPrimaryContainer, newLanHwaddr, readLanParent,
  type HomeNetworkErrorCode, type LanParent,
} from './home-network';
import {
  assignmentPresent, listHostUsbDevices, parseUsbAssignments, resolveUsbPick, usbChoices, usbSlots,
  type HostUsbDevice, type UsbChoice,
} from './usb-devices';
import type { AppManifest, InstallMetadata, UsbAssignment } from './types';

/**
 * The app's page and its settings for the home network and USB devices: what the app asks for, what the
 * owner gave it, and the change. A change of the home network switch restarts the app's own container (its network
 * is set up only at start); a USB device is plugged into or out of the running containers as it is.
 */

export interface AppDeviceStatus {
  appId: string;
  lan: null | {
    reason: string;
    enabled: boolean;
    /** The app is protected only by the YouEye gate: the switch stays off. */
    refused: boolean;
    /** Its address on the home network, as the app reports it (null while it has none). */
    address: string | null;
    homeNetwork: Pick<LanParent, 'kind' | 'detail'>;
  };
  usb: Array<{
    name: string;
    label: string;
    kind: 'serial' | 'raw';
    container: string;
    /** The devices the app says it expects (the picker lists them first). */
    match?: Array<{ vendorid: string; productid?: string }>;
    /** `value`: the choice value that names it (`usbChoices`), so a picker shows it as chosen. */
    assigned: null | { product?: string; vendorid: string; productid: string; byId?: string; present: boolean; value: string };
    choices: UsbChoice[];
  }>;
  /** Devices the app was given that are not plugged in (after a restore to another box, or unplugged). */
  missing: string[];
}

export interface DeviceSettingsDeps {
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  saveMetadata(meta: InstallMetadata): Promise<void>;
  readManifest(appId: string): Promise<AppManifest>;
  usbDevices(): Promise<HostUsbDevice[]>;
  lanParent(): Promise<LanParent>;
  ensureHomeNetwork(parent: LanParent): Promise<void>;
  applyDevices(containerName: string, wanted: ReturnType<typeof wantedDevices>): Promise<boolean>;
  isRunning(containerName: string): Promise<boolean>;
  restart(containerName: string): Promise<void>;
  lanAddress(containerName: string): Promise<string | null>;
  /** Between looks for the address after joining (tests pass a no-op). */
  wait?(ms: number): Promise<void>;
}

async function serverDeps(): Promise<DeviceSettingsDeps> {
  const { readInstallMetadata, saveInstallMetadata } = await import('./metadata');
  const { readInstalledAppManifest } = await import('./frozen-manifest');
  const { incusRequest } = await import('@/lib/incus/server');
  const { restartContainerAndWait } = await import('@/lib/infrastructure/oci-deployer');
  return {
    readMetadata: readInstallMetadata,
    saveMetadata: saveInstallMetadata,
    readManifest: readInstalledAppManifest,
    usbDevices: listHostUsbDevices,
    lanParent: () => readLanParent(),
    ensureHomeNetwork: (parent) => ensureHomeNetwork(parent),
    applyDevices: (containerName, wanted) => applyContainerDevices(containerName, wanted),
    isRunning: async (containerName) => {
      const state = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(containerName)}/state`);
      return state.type !== 'error' && state.metadata?.status === 'Running';
    },
    restart: (containerName) => restartContainerAndWait(containerName, 120),
    lanAddress: (containerName) => homeNetworkAddress(containerName),
  };
}

function primaryOf(meta: InstallMetadata) {
  return meta.containers.find((container) => isPrimaryContainer(meta, container));
}

export async function appDeviceStatus(appId: string, deps?: DeviceSettingsDeps): Promise<AppDeviceStatus> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new DeviceSettingsError(404, 'Installed app not found');
  const manifest = await call.readManifest(appId);
  return statusOf(meta, manifest, call);
}

async function statusOf(meta: InstallMetadata, manifest: AppManifest, call: DeviceSettingsDeps): Promise<AppDeviceStatus> {
  const slots = usbSlots(manifest);
  const devices = slots.length ? await call.usbDevices().catch(() => [] as HostUsbDevice[]) : [];
  const assignments = parseUsbAssignments(meta.usbDevices, slots);
  const usb = slots.map((slot) => {
    const assignment = assignments.find((candidate) => candidate.name === slot.name);
    return {
      name: slot.name, label: slot.label, kind: slot.kind, container: slot.container, ...(slot.match?.length ? { match: slot.match } : {}),
      assigned: assignment ? {
        ...(assignment.product ? { product: assignment.product } : {}), vendorid: assignment.vendorid, productid: assignment.productid,
        ...(assignment.byId ? { byId: assignment.byId } : {}), present: assignmentPresent(assignment, devices),
        value: assignment.kind === 'serial' ? `serial:${assignment.byId}` : `usb:${assignment.vendorid}:${assignment.productid}:${assignment.serial ?? ''}`,
      } : null,
      choices: usbChoices(slot, devices),
    };
  });
  let lan: AppDeviceStatus['lan'] = null;
  if (manifest.lan) {
    const enabled = meta.lan?.enabled === true;
    const primary = primaryOf(meta);
    const parent = await call.lanParent();
    lan = {
      reason: manifest.lan.reason,
      enabled,
      refused: Boolean(homeNetworkRefusal(manifest, meta.sourceId)),
      address: enabled && primary ? await call.lanAddress(primary.containerName).catch(() => null) : null,
      homeNetwork: { kind: parent.kind, ...(parent.detail ? { detail: parent.detail } : {}) },
    };
  }
  return {
    appId: meta.appId,
    lan,
    usb,
    missing: usb.filter((slot) => slot.assigned && !slot.assigned.present).map((slot) => slot.assigned?.product || slot.label),
  };
}

export class DeviceSettingsError extends Error {
  /** `code`: a refusal the screen shows in the owner's language. */
  constructor(readonly status: number, message: string, readonly code?: HomeNetworkErrorCode) {
    super(message);
    this.name = 'DeviceSettingsError';
  }
}

/**
 * The owner's change: `joinHomeNetwork` the switch; `usb` slot name → a choice value (`usbChoices`), or null to
 * take the device away. The caller holds the app (`withAppLifecycle`).
 */
export async function changeAppDevices(
  appId: string,
  change: { joinHomeNetwork?: unknown; usb?: unknown },
  deps?: DeviceSettingsDeps,
): Promise<AppDeviceStatus> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new DeviceSettingsError(404, 'Installed app not found');
  if (meta.lifecycleState === 'installing') throw new DeviceSettingsError(409, 'The app is still being installed');
  const manifest = await call.readManifest(appId);
  const slots = usbSlots(manifest);
  if (change.joinHomeNetwork !== undefined && typeof change.joinHomeNetwork !== 'boolean') {
    throw new DeviceSettingsError(400, 'Invalid home network choice');
  }
  if (change.usb !== undefined && (!change.usb || typeof change.usb !== 'object' || Array.isArray(change.usb))) {
    throw new DeviceSettingsError(400, 'Invalid USB device choice');
  }

  // USB: the record's devices, with the owner's changes.
  let usb: UsbAssignment[] = parseUsbAssignments(meta.usbDevices, slots);
  if (change.usb) {
    const entries = Object.entries(change.usb as Record<string, unknown>);
    const devices = entries.some(([, value]) => typeof value === 'string' && value) ? await call.usbDevices() : [];
    for (const [name, value] of entries) {
      const slot = slots.find((candidate) => candidate.name === name);
      if (!slot) throw new DeviceSettingsError(400, `This app has no USB device "${name.slice(0, 24)}"`);
      if (value !== null && value !== '' && (typeof value !== 'string' || value.length > 300)) {
        throw new DeviceSettingsError(400, 'Invalid USB device choice');
      }
      usb = usb.filter((assignment) => assignment.name !== name);
      if (typeof value === 'string' && value) {
        try {
          usb.push(resolveUsbPick(slot, value, devices));
        } catch (error) {
          throw new DeviceSettingsError(409, error instanceof Error ? error.message : 'The USB device is not plugged in');
        }
      }
    }
  }

  // The home network switch.
  const wasOn = meta.lan?.enabled === true && isLanHwaddr(meta.lan.hwaddr);
  let lanOn = wasOn;
  let hwaddr = isLanHwaddr(meta.lan?.hwaddr) ? meta.lan.hwaddr : undefined;
  if (change.joinHomeNetwork !== undefined) {
    if (!manifest.lan) throw new DeviceSettingsError(400, 'This app does not ask to join the home network');
    lanOn = change.joinHomeNetwork === true;
    if (lanOn && !wasOn) {
      if (homeNetworkRefusal(manifest, meta.sourceId)) {
        const refused = homeNetworkRefused();
        throw new DeviceSettingsError(409, refused.message, refused.code);
      }
      const parent = await call.lanParent();
      if (parent.kind !== 'wired') {
        const refusal = homeNetworkUnavailable(parent);
        throw new DeviceSettingsError(409, refusal.message, refusal.code);
      }
      await call.ensureHomeNetwork(parent);
      hwaddr ??= newLanHwaddr();
    }
  }

  const primary = primaryOf(meta);
  for (const container of meta.containers) {
    if (container.type !== 'oci') continue;
    await call.applyDevices(container.containerName,
      wantedDevices(container.name, container === primary, slots, usb, lanOn ? hwaddr : undefined));
  }
  if (manifest.lan) meta.lan = { enabled: lanOn, ...(hwaddr ? { hwaddr } : {}) };
  if (usb.length) meta.usbDevices = usb;
  else delete meta.usbDevices;
  await call.saveMetadata(meta);
  // Joining or leaving takes a restart: the container sets up its network (and its default route) only at start.
  if (lanOn !== wasOn && primary && await call.isRunning(primary.containerName)) {
    await call.restart(primary.containerName);
    // The household's DHCP server answers a moment after the start: wait up to 10 s, so the answer shows the address.
    if (lanOn) {
      const wait = call.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      for (let look = 0; look < 10 && !(await call.lanAddress(primary.containerName).catch(() => null)); look++) await wait(1000);
    }
  }
  return statusOf(meta, manifest, call);
}
