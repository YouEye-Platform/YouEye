import type { UsbDeviceSpec } from './types';

/** What the owner picks from, without server code: the install dialog and the app's settings use it too. */

export interface HostUsbDevice {
  id: string;
  vendorId: string;
  productId: string;
  manufacturer?: string;
  product?: string;
  serial?: string;
  serialPorts: string[];
}

export interface UsbChoice {
  value: string;
  label: string;
  /** False when the device is not what the app said it expects (the owner may still pick it). */
  matches: boolean;
}

/** The name the owner sees: what the device calls itself, else its vendor and product numbers. */
export function usbDeviceLabel(device: Pick<HostUsbDevice, 'manufacturer' | 'product' | 'vendorId' | 'productId'>): string {
  const name = [device.manufacturer, device.product].filter(Boolean).join(' ');
  return name ? `${name} (${device.vendorId}:${device.productId})` : `USB device ${device.vendorId}:${device.productId}`;
}

export function slotMatches(slot: { match?: UsbDeviceSpec['match'] }, device: Pick<HostUsbDevice, 'vendorId' | 'productId'>): boolean {
  if (!slot.match?.length) return true;
  return slot.match.some((match) => match.vendorid === device.vendorId && (!match.productid || match.productid === device.productId));
}

export function choiceValue(slot: Pick<UsbDeviceSpec, 'kind'>, device: HostUsbDevice, port?: string): string {
  return slot.kind === 'serial' ? `serial:${port}` : `usb:${device.vendorId}:${device.productId}:${device.serial ?? ''}`;
}

/**
 * What the owner may pick for a slot: every serial port of the box for a serial slot (a device with two ports offers
 * both), every device for a raw one; the ones the app expects first.
 */
export function usbChoices(slot: Pick<UsbDeviceSpec, 'kind'> & { match?: UsbDeviceSpec['match'] }, devices: HostUsbDevice[]): UsbChoice[] {
  const choices: UsbChoice[] = [];
  for (const device of devices) {
    const matches = slotMatches(slot, device);
    if (slot.kind === 'serial') {
      for (const port of device.serialPorts) {
        const label = device.serialPorts.length > 1 ? `${usbDeviceLabel(device)}, ${port.match(/-if\d+(-port\d+)?$/)?.[0]?.slice(1) ?? port}` : usbDeviceLabel(device);
        choices.push({ value: choiceValue(slot, device, port), label, matches });
      }
    } else {
      choices.push({ value: choiceValue(slot, device), label: usbDeviceLabel(device), matches });
    }
  }
  return choices.sort((a, b) => Number(b.matches) - Number(a.matches) || a.label.localeCompare(b.label));
}


/**
 * What the install dialog sends for "Join your home network": off when it cannot be on (the app is protected only by
 * the YouEye sign-in, or the box is not wired); nothing when the box could not be asked, so the server's default
 * holds (on, with a note when the box turns out not to be wired); else the switch.
 */
export function homeNetworkInstallChoice(options: {
  asks: boolean; refused: boolean; kind: 'wired' | 'wireless' | 'none' | null; on: boolean;
}): { joinHomeNetwork?: boolean } {
  if (!options.asks) return {};
  if (options.refused || (options.kind !== null && options.kind !== 'wired') || !options.on) return { joinHomeNetwork: false };
  return options.kind === 'wired' ? { joinHomeNetwork: true } : {};
}
