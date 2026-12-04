import { applyContainerDevices } from './app-devices';
import {
  appliedGpu, appNeedsGpu, appUsesGpu, boxMemoryMiB, containerImage, gpuDevicesFor, gpuHeldByMemory, gpuImagesDiffer,
  gpuPlacement, gpuPlacementRecord, gpuUses, gpuVariables, readHostGpus, recordedGpuPlacement, samePlacement,
  type GpuVendor, type HostGpuState,
} from './gpu';
import { isUsbDevice } from './usb-devices';
import { isLanNic, LAN_DEVICE } from './home-network';
import type { AppManifest, InstallMetadata } from './types';

/**
 * The app's "Uses the GPU" switch (Settings → Apps → the app, `PATCH /api/apps/<id>/gpu`, `youeye app gpu`) and the
 * app's `gpu` setup file, which sets the app's own hardware acceleration from `${gpu.on}`/`${gpu.vendor}`.
 *
 * - A switch change that keeps every image plugs the render node into the running containers or takes it out
 *   (`gpu0`, hot-plug) and runs the setup file: on, the device first; off, the setup file first, so the app never
 *   asks for a device it does not have. An app that looks for the GPU only when it starts restarts in its setup file.
 * - One that changes an image (a sidecar's `gpu.images`) goes through the update transaction instead
 *   (`updateMarketApp` with `gpu`): the installed release set up again, with checkpoint and rollback.
 * - The GPU watch (`gpu-watch.ts`) does the same when the box's GPU changes.
 */

export interface AppGpuStatus {
  /** What the app uses the GPU for. */
  use: Array<'video' | 'compute'>;
  /** The app needs a GPU: its switch stays on. */
  required: boolean;
  /** The owner's switch. */
  on: boolean;
  /** The app uses the GPU now: the switch is on and the box has one. */
  active: boolean;
  /** The box's GPU apps use, or null: none (or the box could not tell, `known: false`). */
  host: null | { vendor: GpuVendor; product?: string };
  known: boolean;
  /**
   * The box has a GPU but less memory than some of the app's containers need to use it (`gpu.memory`): what those
   * use it for stays on the processor, and the most memory one of them needs (MiB). Absent: none is held back.
   */
  lowMemory?: { use: Array<'video' | 'compute'>; neededMiB: number };
}

export class GpuSwitchError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GpuSwitchError';
  }
}

export function appGpuStatus(
  manifest: Pick<AppManifest, 'containers'>, meta: Pick<InstallMetadata, 'gpu'>, state: HostGpuState | null,
): AppGpuStatus | null {
  if (!appUsesGpu(manifest)) return null;
  const chosen = state?.chosen ?? null;
  const on = meta.gpu?.on === true;
  const lowMemory = chosen && state ? gpuHeldByMemory(manifest, state.memoryMiB) : null;
  return {
    use: gpuUses(manifest),
    required: appNeedsGpu(manifest),
    on,
    active: on && chosen !== null,
    host: chosen ? { vendor: chosen.vendor, ...(chosen.product ? { product: chosen.product } : {}) } : null,
    known: state !== null,
    ...(lowMemory ? { lowMemory } : {}),
  };
}

type Devices = Record<string, Record<string, string>>;

export interface GpuSwitchDeps {
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  saveMetadata(meta: InstallMetadata): Promise<void>;
  readManifest(appId: string): Promise<AppManifest>;
  gpus(): Promise<HostGpuState>;
  /** The container's GPU device set to `gpu` (`{}`: none), every other device as it is. */
  setGpuDevice(containerName: string, gpu: Devices): Promise<boolean>;
  runSetup(appId: string, manifest: AppManifest, active: GpuVendor | null): Promise<void>;
}

async function serverDeps(): Promise<GpuSwitchDeps> {
  const { readInstallMetadata, saveInstallMetadata } = await import('./metadata');
  const { readInstalledAppManifest } = await import('./frozen-manifest');
  return {
    readMetadata: readInstallMetadata,
    saveMetadata: saveInstallMetadata,
    readManifest: readInstalledAppManifest,
    gpus: () => readHostGpus({ refresh: true }),
    setGpuDevice: (containerName, gpu) => setContainerGpu(containerName, gpu),
    runSetup: (appId, manifest, active) => runGpuSetup(appId, manifest, active),
  };
}

/** The container's `gpu0` set to `gpu`, keeping its USB devices and home network NIC as they are. */
export async function setContainerGpu(containerName: string, gpu: Devices): Promise<boolean> {
  const { incusRequest } = await import('@/lib/incus/server');
  const current = await incusRequest<{ devices?: Devices }>('GET', `/1.0/instances/${encodeURIComponent(containerName)}`);
  if (current.type === 'error' || !current.metadata) throw new Error(`${containerName} could not be read: ${current.error || 'Incus refused'}`);
  const devices = current.metadata.devices ?? {};
  const usb = Object.fromEntries(Object.entries(devices).filter(([name, device]) => isUsbDevice(name, device)));
  const lan = Object.entries(devices).find(([name, device]) => name === LAN_DEVICE && isLanNic(name, device))?.[1] ?? null;
  return applyContainerDevices(containerName, { usb, lan, gpu });
}

/** Run the app's `gpu` setup file (if it has one) for the GPU it uses now (`active`, null: none). */
export async function runGpuSetup(appId: string, manifest: AppManifest, active: GpuVendor | null): Promise<void> {
  const { setupFor, runSetup } = await import('./setup-runner');
  if (!setupFor(manifest, 'gpu')) return;
  const { readInstallMetadata } = await import('./metadata');
  const { installedSetupVariables, setupContainers } = await import('./setup-context');
  const meta = await readInstallMetadata(appId);
  if (!meta) throw new Error(`${appId} is not installed`);
  const variables = await installedSetupVariables(manifest, meta);
  variables.gpu = gpuVariables(active);
  await runSetup(manifest, 'gpu', { appId, containers: setupContainers(manifest, meta), variables });
}

/**
 * What a switch change (or a change of the box's GPU or memory) does: `live` (devices and the setup file), `update`
 * (an image changes: the update transaction), or `none` (nothing to change). The record says what the app was set up
 * for (`gpu.applied`, `gpu.held`); `memoryMiB` is the box's memory now.
 */
export function gpuChangeKind(
  manifest: Pick<AppManifest, 'containers'>, meta: Pick<InstallMetadata, 'gpu'>, active: GpuVendor | null,
  memoryMiB: number | null = boxMemoryMiB(),
): 'none' | 'live' | 'update' {
  const before = recordedGpuPlacement(meta);
  const after = gpuPlacement(manifest, active, memoryMiB, before);
  if (gpuImagesDiffer(manifest, before, after)) return 'update';
  return samePlacement(before, after) && meta.gpu?.applied !== undefined && !meta.gpu.setupPending ? 'none' : 'live';
}

/**
 * Set the app's GPU live: the device on each of its containers that asks, the setup file, the record. `on` is the
 * owner's switch; `chosen` the box's GPU. The caller holds the app and has checked that no image changes. A stopped
 * app gets its devices and record now; its setup file (which talks to the running app) is left pending for the GPU
 * watch, which runs it once the app runs again.
 */
export async function applyGpuLive(
  meta: InstallMetadata, manifest: AppManifest, on: boolean, chosen: HostGpuState['chosen'],
  deps: Pick<GpuSwitchDeps, 'setGpuDevice' | 'runSetup' | 'saveMetadata'>, memoryMiB: number | null = boxMemoryMiB(),
): Promise<void> {
  const active = on ? chosen : null;
  const before = recordedGpuPlacement(meta);
  const placement = gpuPlacement(manifest, active?.vendor ?? null, memoryMiB, before);
  const containers = meta.containers.filter((container) => container.type === 'oci').map((container) => ({
    container, spec: manifest.containers.find((candidate) => candidate.name === container.name),
  }));
  // Checked before anything changes.
  for (const { container, spec } of containers) {
    if (spec && containerImage(spec, placement) !== containerImage(spec, before)) {
      throw new Error(`${container.containerName} would need another image`);
    }
  }
  const setDevices = async () => {
    for (const { container, spec } of containers) {
      await deps.setGpuDevice(container.containerName, gpuDevicesFor(spec, active, placement.held));
    }
  };
  const record = { on, ...gpuPlacementRecord(placement) };
  const stopped = meta.desiredState === 'stopped';
  try {
    if (active) {
      await setDevices();
      if (!stopped) await deps.runSetup(meta.appId, manifest, active.vendor);
    } else {
      if (!stopped) await deps.runSetup(meta.appId, manifest, null);
      await setDevices();
    }
  } catch (error) {
    // Part of it may be done: the record says what it is for, with the setup pending, and the GPU watch finishes it.
    meta.gpu = { ...record, setupPending: true };
    await deps.saveMetadata(meta).catch((failure) => {
      console.warn(`[gpu] recording the pending GPU setup of ${meta.appId}: ${failure instanceof Error ? failure.message : String(failure)}`);
    });
    throw error;
  }
  meta.gpu = { ...record, ...(stopped ? { setupPending: true as const } : {}) };
  await deps.saveMetadata(meta);
}

/**
 * The owner's switch. Returns `update` when the change must go through the update transaction (the caller runs
 * `updateMarketApp({ appId, gpu: on })` without holding the app); else the change is made and the status returned.
 * The caller holds the app (`withAppLifecycle`).
 */
export async function changeAppGpu(
  appId: string, on: unknown, deps?: GpuSwitchDeps,
): Promise<{ status: AppGpuStatus } | { update: true }> {
  if (typeof on !== 'boolean') throw new GpuSwitchError(400, 'Invalid GPU choice: on is true or false');
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new GpuSwitchError(404, 'Installed app not found');
  if (meta.lifecycleState === 'installing') throw new GpuSwitchError(409, 'The app is still being installed');
  const manifest = await call.readManifest(appId);
  if (!appUsesGpu(manifest)) throw new GpuSwitchError(400, `${manifest.metadata.name} does not use a GPU`);
  if (!on && appNeedsGpu(manifest)) throw new GpuSwitchError(409, `${manifest.metadata.name} needs the GPU: it can't be turned off`);
  let state: HostGpuState;
  try {
    state = await call.gpus();
  } catch {
    throw new GpuSwitchError(503, 'The box could not tell whether it has a GPU; try again in a moment');
  }
  if (on && !state.chosen) throw new GpuSwitchError(409, 'This box has no GPU (AMD or Intel)');
  const active = on ? state.chosen : null;
  const kind = gpuChangeKind(manifest, meta, active?.vendor ?? null, state.memoryMiB);
  if (kind === 'update') return { update: true };
  if (kind === 'live' || meta.gpu?.on !== on) await applyGpuLive(meta, manifest, on, state.chosen, call, state.memoryMiB);
  return { status: appGpuStatus(manifest, meta, state)! };
}

/** The app's GPU status for its page and settings (null: the app does not use a GPU). */
export async function readAppGpuStatus(appId: string, deps?: Pick<GpuSwitchDeps, 'readMetadata' | 'readManifest'>): Promise<AppGpuStatus | null> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new GpuSwitchError(404, 'Installed app not found');
  const manifest = await call.readManifest(appId);
  return appGpuStatus(manifest, meta, await readHostGpus().catch(() => null));
}

/** The app's `gpu` setup file still has to run (it failed): the GPU watch runs it within five minutes. */
export async function markGpuSetupPending(appId: string): Promise<void> {
  const { readInstallMetadata, saveInstallMetadata } = await import('./metadata');
  const meta = await readInstallMetadata(appId);
  if (!meta?.gpu) return;
  meta.gpu = { ...meta.gpu, setupPending: true };
  await saveInstallMetadata(meta);
}

/**
 * After a restore brought back the app's own database, which may hold another acceleration setting than the one the
 * install's setup file wrote: the `gpu` setup file runs again for the GPU the app uses now. When it cannot run now
 * (the kept images are another GPU's, the app is stopped, the box could not read its GPU, or the run failed) the
 * record says the setup is pending, and the GPU watch runs it.
 */
export async function rerunGpuSetupAfterRestore(appId: string, manifest: AppManifest): Promise<'ran' | 'pending' | 'none'> {
  if (!appUsesGpu(manifest)) return 'none';
  const { setupFor } = await import('./setup-runner');
  if (!setupFor(manifest, 'gpu')) return 'none';
  const { readInstallMetadata } = await import('./metadata');
  const meta = await readInstallMetadata(appId);
  if (!meta?.gpu) return 'none';
  const chosen = await readHostGpus().then((state) => state.chosen, () => undefined);
  const active = chosen === undefined ? undefined : meta.gpu.on ? chosen?.vendor ?? null : null;
  if (active !== undefined && meta.desiredState !== 'stopped' && meta.gpu.applied !== undefined && appliedGpu(meta) === active) {
    try {
      await runGpuSetup(appId, manifest, active);
      return 'ran';
    } catch (error) {
      console.warn(`[gpu] setup/gpu.yaml of ${appId} after its restore: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await markGpuSetupPending(appId);
  return 'pending';
}
