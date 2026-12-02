import type { AppManifest, UsbAssignment, UsbDeviceSpec } from './types';
import { choiceValue, type HostUsbDevice } from './usb-choices';

export { slotMatches, usbChoices, usbDeviceLabel, type HostUsbDevice, type UsbChoice } from './usb-choices';

/**
 * USB devices for apps: any container app (its own container or a sidecar) may name USB device slots in its
 * manifest (`usb:`); the owner picks which plugged-in device fills each, by name, at install or later in the app's
 * settings. The pick is kept in install.json (`UsbAssignment`) and turned into an Incus device on the container:
 *
 * - `serial` (a Zigbee or Z-Wave stick, most radios): `unix-char` from the port's stable name under
 *   /dev/serial/by-id to the manifest's `path` (`/dev/ttyUSB0`). The by-id name stays the same across reboots and
 *   ports, where /dev/ttyUSB0 on the host may not.
 * - `raw` (a device the app talks USB to, through libusb): `usb` by vendor, product and serial number; Incus hands
 *   it in under /dev/bus/usb and follows unplug and replug itself.
 *
 * Both are `required: false`: the app starts without its device (unplugged, or missing after a restore to another
 * box), and the app's page says so. Incus does not follow a by-id link that comes back after a replug (udev removes
 * the link and makes it again), so the USB watch (`usb-watch.ts`) applies a serial device again when its port comes
 * back.
 */

export interface UsbSlot extends UsbDeviceSpec {
  /** The manifest container name (`app` or a sidecar's). */
  container: string;
}

const HEX4 = /^[0-9a-f]{4}$/;
const BY_ID = /^[A-Za-z0-9._:+@-]{1,200}$/;
const SERIAL = /^[A-Za-z0-9._:+-]{1,64}$/;
const SLOT_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const DEVICE_PATH = /^\/dev\/[A-Za-z0-9._/-]+$/;
const TEXT_MAX = 128;

/** Every USB slot of the app, its own container's first. */
export function usbSlots(manifest: Pick<AppManifest, 'containers'>): UsbSlot[] {
  return (manifest.containers ?? []).flatMap((container) => (container.usb ?? []).map((slot) => ({ ...slot, container: container.name })));
}

/** The Incus device name of a slot. */
export function usbDeviceName(slotName: string): string {
  if (!SLOT_NAME.test(slotName)) throw new Error('Invalid USB device name');
  return `usb-${slotName}`;
}

/** True for an Incus device YouEye made for a USB slot. */
export function isUsbDevice(deviceName: string, device: Record<string, string> | undefined): boolean {
  return /^usb-[a-z][a-z0-9-]{0,23}$/.test(deviceName) && (device?.type === 'unix-char' || device?.type === 'usb');
}

/** Spine's list, checked: only what is safe to put in an Incus device. */
export function parseHostUsbDevices(raw: unknown): HostUsbDevice[] {
  const list = raw && typeof raw === 'object' ? (raw as { devices?: unknown }).devices : undefined;
  if (!Array.isArray(list)) return [];
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, TEXT_MAX) : undefined);
  const devices: HostUsbDevice[] = [];
  for (const item of list.slice(0, 64)) {
    if (!item || typeof item !== 'object') continue;
    const value = item as Record<string, unknown>;
    const vendorId = String(value.vendor_id ?? '').toLowerCase();
    const productId = String(value.product_id ?? '').toLowerCase();
    if (typeof value.id !== 'string' || !/^[0-9]+-[0-9]+(\.[0-9]+)*$/.test(value.id) || !HEX4.test(vendorId) || !HEX4.test(productId)) continue;
    const serial = text(value.serial);
    devices.push({
      id: value.id,
      vendorId,
      productId,
      manufacturer: text(value.manufacturer),
      product: text(value.product),
      serial: serial && SERIAL.test(serial) ? serial : undefined,
      serialPorts: Array.isArray(value.serial_ports)
        ? value.serial_ports.filter((port): port is string => typeof port === 'string' && BY_ID.test(port)).slice(0, 16)
        : [],
    });
  }
  return devices;
}

/** The box's USB devices, from Spine. */
export async function listHostUsbDevices(): Promise<HostUsbDevice[]> {
  const { spineClient } = await import('@/lib/spine/client');
  return parseHostUsbDevices(await spineClient.getUsbDevices());
}

/** The record for the owner's pick, or an error naming what is wrong. Only a device plugged in now can be picked. */
export function resolveUsbPick(slot: UsbSlot, value: string, devices: HostUsbDevice[]): UsbAssignment {
  for (const device of devices) {
    if (slot.kind === 'serial') {
      for (const port of device.serialPorts) {
        if (choiceValue(slot, device, port) === value) {
          return { name: slot.name, container: slot.container, kind: 'serial', vendorid: device.vendorId, productid: device.productId,
            ...(device.serial ? { serial: device.serial } : {}), byId: port, ...(device.product ? { product: device.product } : {}) };
        }
      }
    } else if (choiceValue(slot, device) === value) {
      return { name: slot.name, container: slot.container, kind: 'raw', vendorid: device.vendorId, productid: device.productId,
        ...(device.serial ? { serial: device.serial } : {}), ...(device.product ? { product: device.product } : {}) };
    }
  }
  throw new Error(`The USB device picked for "${slot.label}" is not plugged in; plug it in and pick it again`);
}

/** The owner's picks for an install or a settings change, checked against the slots and the devices plugged in. */
export function resolveUsbPicks(
  slots: UsbSlot[], picks: Record<string, unknown> | undefined, devices: HostUsbDevice[],
): UsbAssignment[] {
  if (picks === undefined) return [];
  if (!picks || typeof picks !== 'object' || Array.isArray(picks)) throw new Error('Invalid USB device choice');
  const assignments: UsbAssignment[] = [];
  for (const [name, value] of Object.entries(picks)) {
    const slot = slots.find((candidate) => candidate.name === name);
    if (!slot) throw new Error(`This app has no USB device "${name.slice(0, 24)}"`);
    if (value === null || value === '') continue;
    if (typeof value !== 'string' || value.length > 300) throw new Error('Invalid USB device choice');
    assignments.push(resolveUsbPick(slot, value, devices));
  }
  return assignments;
}

/** A backed-up record's assignments, kept only where they still fit the manifest's slots. */
export function parseUsbAssignments(raw: unknown, slots: UsbSlot[]): UsbAssignment[] {
  if (!Array.isArray(raw)) return [];
  const kept: UsbAssignment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const value = item as Record<string, unknown>;
    const slot = slots.find((candidate) => candidate.name === value.name && candidate.container === value.container);
    if (!slot || value.kind !== slot.kind || kept.some((other) => other.name === slot.name)) continue;
    if (typeof value.vendorid !== 'string' || !HEX4.test(value.vendorid) || typeof value.productid !== 'string' || !HEX4.test(value.productid)) continue;
    if (slot.kind === 'serial' && (typeof value.byId !== 'string' || !BY_ID.test(value.byId))) continue;
    kept.push({
      name: slot.name, container: slot.container, kind: slot.kind, vendorid: value.vendorid, productid: value.productid,
      ...(typeof value.serial === 'string' && SERIAL.test(value.serial) ? { serial: value.serial } : {}),
      ...(slot.kind === 'serial' ? { byId: value.byId as string } : {}),
      ...(typeof value.product === 'string' && value.product.trim() ? { product: value.product.trim().slice(0, TEXT_MAX) } : {}),
    });
  }
  return kept;
}

/** The Incus device of an assignment. */
export function usbIncusDevice(slot: Pick<UsbSlot, 'kind' | 'path'>, assignment: UsbAssignment): Record<string, string> {
  if (!HEX4.test(assignment.vendorid) || !HEX4.test(assignment.productid)) throw new Error('Invalid USB device identity');
  if (slot.kind === 'serial') {
    if (!assignment.byId || !BY_ID.test(assignment.byId) || !slot.path || !DEVICE_PATH.test(slot.path) || slot.path.includes('..')) {
      throw new Error('Invalid USB serial device');
    }
    return { type: 'unix-char', source: `/dev/serial/by-id/${assignment.byId}`, path: slot.path, required: 'false' };
  }
  return {
    type: 'usb', vendorid: assignment.vendorid, productid: assignment.productid,
    ...(assignment.serial && SERIAL.test(assignment.serial) ? { serial: assignment.serial } : {}), required: 'false',
  };
}

/** The Incus devices of one container (by its manifest name). */
export function usbDevicesFor(container: string, slots: UsbSlot[], assignments: UsbAssignment[]): Record<string, Record<string, string>> {
  const devices: Record<string, Record<string, string>> = {};
  for (const assignment of assignments) {
    if (assignment.container !== container) continue;
    const slot = slots.find((candidate) => candidate.name === assignment.name && candidate.container === container);
    if (slot) devices[usbDeviceName(slot.name)] = usbIncusDevice(slot, assignment);
  }
  return devices;
}

/** Whether an assigned device is plugged in now. */
export function assignmentPresent(assignment: UsbAssignment, devices: HostUsbDevice[]): boolean {
  return devices.some((device) => device.vendorId === assignment.vendorid && device.productId === assignment.productid
    && (!assignment.serial || device.serial === assignment.serial)
    && (assignment.kind !== 'serial' || device.serialPorts.includes(assignment.byId ?? '')));
}
