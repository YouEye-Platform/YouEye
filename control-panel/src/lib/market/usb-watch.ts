import { applyContainerDevices } from './app-devices';
import { listHostUsbDevices, usbDeviceName, usbDevicesFor, usbSlots, parseUsbAssignments, type HostUsbDevice } from './usb-devices';
import type { AppManifest, InstallMetadata } from './types';

/**
 * Serial USB devices come back after a replug. Incus forwards a serial device by its stable name under
 * /dev/serial/by-id; when it is unplugged, udev removes that link and the device node in the container is left
 * behind, and when it is plugged in again, Incus does not see the new link (it watches the path it was given, which
 * udev deleted). Taking the device out of the container and putting it back makes Incus look again, so this watch
 * does that when a serial port an app was given comes back. Raw USB devices need nothing: Incus follows them itself.
 *
 * It looks every 5 s, and only while some app has a serial device; the first look after the Control Panel starts
 * only notes which ports are there (re-plugging a device an app has open would interrupt it). An app another
 * operation holds is left alone; its port is looked at again at the next pass.
 */

const POLL_MS = 5_000;
/** The installed apps are read again this often (an app given its first serial device starts the watch). */
const APPS_MS = 60_000;

export interface UsbWatchDeps {
  apps(): Promise<InstallMetadata[]>;
  manifest(appId: string): Promise<AppManifest>;
  devices(): Promise<HostUsbDevice[]>;
  busy(appId: string): boolean;
  /** Runs `work` holding the app. */
  hold<T>(appId: string, work: () => Promise<T>): Promise<T>;
  isRunning(containerName: string): Promise<boolean>;
  apply(containerName: string, usb: Record<string, Record<string, string>>): Promise<void>;
  log(message: string): void;
}

export function createUsbWatch(deps: UsbWatchDeps) {
  /** `<appId>/<slot>` → whether its port was there at the last look. */
  const seen = new Map<string, boolean>();
  let apps: InstallMetadata[] = [];
  let appsAt = Number.NEGATIVE_INFINITY;

  async function tick(now = Date.now()): Promise<void> {
    if (now - appsAt >= APPS_MS) {
      apps = (await deps.apps()).filter((meta) => meta.lifecycleState !== 'installing'
        && (meta.usbDevices ?? []).some((assignment) => assignment.kind === 'serial'));
      appsAt = now;
    }
    if (apps.length === 0) {
      seen.clear();
      return;
    }
    const ports = new Set((await deps.devices()).flatMap((device) => device.serialPorts));
    for (const meta of apps) {
      const back: string[] = [];
      for (const assignment of meta.usbDevices ?? []) {
        if (assignment.kind !== 'serial' || !assignment.byId) continue;
        const key = `${meta.appId}/${assignment.name}`;
        const present = ports.has(assignment.byId);
        const before = seen.get(key);
        if (before === false && present) back.push(assignment.name);
        // A busy app keeps its last state, so the port is applied again once the app is free.
        if (!(before === false && present && deps.busy(meta.appId))) seen.set(key, present);
      }
      if (back.length === 0 || deps.busy(meta.appId)) continue;
      await deps.hold(meta.appId, () => reapply(meta.appId, back)).catch((error) => {
        for (const name of back) seen.set(`${meta.appId}/${name}`, false);
        deps.log(`${meta.appId}: its USB device could not be applied again: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  /** Out and back in, for the slots whose port came back, on each running container that has them. */
  async function reapply(appId: string, names: string[]): Promise<void> {
    const meta = (await deps.apps()).find((candidate) => candidate.appId === appId);
    if (!meta) return;
    const slots = usbSlots(await deps.manifest(appId));
    const assignments = parseUsbAssignments(meta.usbDevices, slots);
    for (const container of meta.containers) {
      const usb = usbDevicesFor(container.name, slots, assignments);
      const affected = names.map(usbDeviceName).filter((device) => usb[device]);
      if (affected.length === 0 || !await deps.isRunning(container.containerName)) continue;
      const without = Object.fromEntries(Object.entries(usb).filter(([device]) => !affected.includes(device)));
      await deps.apply(container.containerName, without);
      await deps.apply(container.containerName, usb);
      deps.log(`${appId}: ${affected.join(', ')} plugged in again; given to ${container.containerName} again`);
    }
  }

  return { tick };
}

let started = false;

/** Started once per process (`instrumentation.ts`). */
export function startUsbWatch(): void {
  if (started) return;
  started = true;
  void (async () => {
    const { listInstalledApps } = await import('./metadata');
    const { readInstalledAppManifest } = await import('./frozen-manifest');
    const { isAppHeld, withAppLifecycle } = await import('./update-admission');
    const { incusRequest } = await import('@/lib/incus/server');
    const watch = createUsbWatch({
      apps: listInstalledApps,
      manifest: readInstalledAppManifest,
      devices: listHostUsbDevices,
      busy: isAppHeld,
      hold: (appId, work) => withAppLifecycle(appId, work),
      isRunning: async (containerName) => {
        const state = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(containerName)}/state`);
        return state.type !== 'error' && state.metadata?.status === 'Running';
      },
      apply: async (containerName, usb) => {
        const current = await incusRequest<{ devices?: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${encodeURIComponent(containerName)}`);
        const lan = current.type === 'error' ? undefined : current.metadata?.devices?.lan0;
        await applyContainerDevices(containerName, { usb, lan: lan ?? null });
      },
      log: (message) => console.log(`[usb-watch] ${message}`),
    });
    let failing = false;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      try {
        await watch.tick();
        failing = false;
      } catch (error) {
        if (!failing) console.warn(`[usb-watch] ${error instanceof Error ? error.message : String(error)}`);
        failing = true;
      }
    }
  })();
}
