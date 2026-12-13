import { applyGpuLive, gpuChangeKind, type GpuSwitchDeps } from './app-gpu';
import { appUsesGpu, gpuDevicesFor, gpuPlacement, readHostGpus, recordedGpuPlacement, samePlacement, type HostGpuState } from './gpu';
import type { AppManifest, InstallMetadata } from './types';

/**
 * The box's GPU can change: a render node renamed after a reboot (`renderD128` is not always the same card), a GPU
 * added, taken out or given to the box by its host. The Control Panel reads the GPUs at start and every few minutes,
 * and brings each app that uses the GPU in line: the device's source, and, when the GPU the app was set up for changed
 * (the record's `gpu.applied`) or the box's memory moves a container to or from it (`gpu.held`, `gpu.memory`), the
 * setup file live, or the update transaction when an image changes. A GPU the box
 * could not read changes nothing. An app another operation holds is left for the next pass, and so is an update that
 * could not start (another app's update, a System update or an operation on this app held the way); an update that
 * started and failed is not tried again for the same GPU until the Control Panel restarts. A setup file left pending (it failed, the app
 * was stopped, a restored database) runs here once the app runs; one that fails three times in a row is left until
 * the Control Panel restarts or the owner uses the app's switch.
 */

const FIRST_MS = 20_000;
const EVERY_MS = 5 * 60_000;
const LIVE_TRIES = 3;

export interface GpuWatchDeps extends Pick<GpuSwitchDeps, 'setGpuDevice' | 'runSetup' | 'saveMetadata'> {
  gpus(): Promise<HostGpuState>;
  apps(): Promise<InstallMetadata[]>;
  manifest(appId: string): Promise<AppManifest>;
  busy(appId: string): boolean;
  hold<T>(appId: string, work: () => Promise<T>): Promise<T>;
  /** The update transaction with the switch as it is (`updateMarketApp({ appId, gpu })`). */
  update(appId: string, on: boolean): Promise<GpuWatchUpdateResult>;
  log(message: string): void;
}

/** What the watch reads of `updateMarketApp`'s result. */
export interface GpuWatchUpdateResult { success: boolean; error?: string; errorCode?: string; operationId?: string }

// Codes of an update that never started: the one-at-a-time queue or a lifecycle lock stayed busy for its wait
// (`operation_in_progress`), or the admission refused it (`recovery_required`: a System update or an unfinished update
// owns the way), or the app queue is stopped (`queue_stopped`: the Control Panel's start gave up). Only before a
// journal operation: a recovery that failed has one and is a real failure.
const NOT_STARTED = new Set(['operation_in_progress', 'recovery_required', 'queue_stopped']);
const BUSY_NAMES = /AppLifecycleBusyError|AppNetworkLockBusyError|AppLifecycleAdmissionError|executor lock is busy/;

/** The update did not start (busy, or refused at admission): nothing changed, so the next pass tries again. */
export function gpuUpdateNotStarted(outcome: { result: GpuWatchUpdateResult } | { error: unknown }): boolean {
  if ('result' in outcome) {
    const { result } = outcome;
    return !result.success && !result.operationId && NOT_STARTED.has(result.errorCode ?? '');
  }
  const { error } = outcome;
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && NOT_STARTED.has(error.code)) return true;
  return error instanceof Error && BUSY_NAMES.test(`${error.name} ${error.message}`);
}

export function createGpuWatch(deps: GpuWatchDeps) {
  const failed = new Set<string>();
  // Live setups that failed in a row, per app and what it is set up for: after LIVE_TRIES the file is not run again
  // until the Control Panel restarts (the owner's switch still runs it). A file that keeps failing at the same step
  // would otherwise repeat whatever it changes first every five minutes.
  const liveFailures = new Map<string, number>();

  async function tick(): Promise<void> {
    let state: HostGpuState;
    try {
      state = await deps.gpus();
    } catch {
      return;
    }
    const apps = (await deps.apps()).filter((meta) => meta.lifecycleState !== 'installing' && meta.gpu);
    for (const listed of apps) {
      if (deps.busy(listed.appId)) continue;
      const manifest = await deps.manifest(listed.appId).catch(() => null);
      if (!manifest || !appUsesGpu(manifest)) continue;
      const listedActive = listed.gpu?.on === true ? state.chosen : null;
      if (gpuChangeKind(manifest, listed, listedActive?.vendor ?? null, state.memoryMiB) === 'update') {
        // Read again just before: another app's update may have taken minutes, and the owner may have changed this
        // app's switch (or set it up) meanwhile. The update runs with the switch as it is now.
        const fresh = (await deps.apps()).find((candidate) => candidate.appId === listed.appId);
        if (!fresh?.gpu || deps.busy(listed.appId)) continue;
        const on = fresh.gpu.on === true;
        const active = on ? state.chosen : null;
        if (gpuChangeKind(manifest, fresh, active?.vendor ?? null, state.memoryMiB) !== 'update') continue;
        const key = `${listed.appId}/${active?.vendor ?? 'none'}`;
        if (failed.has(key)) continue;
        deps.log(`${listed.appId}: an image changes with the box's GPU or memory; setting the app up again`);
        const outcome = await deps.update(listed.appId, on).then((result) => ({ result }), (error: unknown) => ({ error }));
        if (gpuUpdateNotStarted(outcome)) {
          deps.log(`${listed.appId}: the update for the GPU could not start yet; tried again on the next pass`);
          continue;
        }
        const result = 'result' in outcome ? outcome.result : { success: false, error: String(outcome.error) };
        if (!result.success) {
          failed.add(key);
          deps.log(`${listed.appId}: setting it up for the GPU failed (it is not tried again for this GPU): ${result.error ?? 'unknown'}`);
        }
        continue;
      }
      await deps.hold(listed.appId, async () => {
        // Read again under the hold: the switch may have changed since the list was read.
        const meta = (await deps.apps()).find((candidate) => candidate.appId === listed.appId);
        if (!meta?.gpu) return;
        const nowActive = meta.gpu.on ? state.chosen : null;
        let kind = gpuChangeKind(manifest, meta, nowActive?.vendor ?? null, state.memoryMiB);
        // A stopped app whose setup only waits (the same GPU): its setup file runs once it runs again; meanwhile only
        // its devices follow the GPU.
        if (kind === 'live' && meta.desiredState === 'stopped' && meta.gpu.applied !== undefined
          && samePlacement(recordedGpuPlacement(meta), gpuPlacement(manifest, nowActive?.vendor ?? null, state.memoryMiB, recordedGpuPlacement(meta)))) {
          kind = 'none';
        }
        // Set up (by the switch, an update or this watch): failures counted before no longer hold the file back.
        if (kind !== 'live') for (const key of liveFailures.keys()) if (key.startsWith(`${meta.appId}/`)) liveFailures.delete(key);
        if (kind === 'live') {
          const placement = gpuPlacement(manifest, nowActive?.vendor ?? null, state.memoryMiB, recordedGpuPlacement(meta));
          const key = `${meta.appId}/${placement.vendor ?? 'none'}/${placement.held.join(',')}`;
          const failures = liveFailures.get(key) ?? 0;
          if (failures >= LIVE_TRIES) return;
          try {
            await applyGpuLive(meta, manifest, meta.gpu.on, state.chosen, deps, state.memoryMiB);
          } catch (error) {
            liveFailures.set(key, failures + 1);
            if (failures + 1 >= LIVE_TRIES) {
              deps.log(`${meta.appId}: its GPU setup failed ${LIVE_TRIES} times in a row; it is not tried again until the Control Panel restarts or the switch is used`);
            }
            throw error;
          }
          liveFailures.delete(key);
          deps.log(`${meta.appId}: now set up for ${nowActive ? `the ${nowActive.vendor} GPU` : 'the processor'}`);
        } else if (kind === 'none') {
          // The same GPU, perhaps under another render node name: only the device follows it (and one left from
          // before, while the app uses none, goes). A container on the processor for lack of memory gets none.
          for (const container of meta.containers) {
            if (container.type !== 'oci') continue;
            const spec = manifest.containers.find((candidate) => candidate.name === container.name);
            if (!spec) continue;
            // A container without `gpu:` gets none: one left by an update that could not read the GPU goes.
            if (await deps.setGpuDevice(container.containerName, gpuDevicesFor(spec, nowActive, recordedGpuPlacement(meta).held))) {
              deps.log(`${meta.appId}: the GPU device of ${container.containerName} ${nowActive ? `now points at /dev/dri/${nowActive.render}` : 'was taken out'}`);
            }
          }
        }
      }).catch((error) => deps.log(`${listed.appId}: its GPU could not be brought in line: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  return { tick };
}

let started = false;

/** Started once per process (`instrumentation.ts`). */
export function startGpuWatch(): void {
  if (started) return;
  started = true;
  void (async () => {
    const { listInstalledApps, saveInstallMetadata } = await import('./metadata');
    const { readInstalledAppManifest } = await import('./frozen-manifest');
    const { isAppHeld, withAppLifecycle } = await import('./update-admission');
    const { setContainerGpu, runGpuSetup } = await import('./app-gpu');
    const watch = createGpuWatch({
      gpus: () => readHostGpus({ refresh: true }),
      apps: listInstalledApps,
      manifest: readInstalledAppManifest,
      busy: isAppHeld,
      hold: (appId, work) => withAppLifecycle(appId, work),
      // Through the app queue, as a background job: it waits for the installs and updates ahead of it.
      update: async (appId, on) => (await import('./update-http')).runQueuedUpdate({ appId, gpu: on }, 'background'),
      setGpuDevice: setContainerGpu,
      runSetup: runGpuSetup,
      saveMetadata: saveInstallMetadata,
      log: (message) => console.log(`[gpu-watch] ${message}`),
    });
    let wait = FIRST_MS;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = EVERY_MS;
      try {
        await watch.tick();
      } catch (error) {
        console.warn(`[gpu-watch] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  })();
}
