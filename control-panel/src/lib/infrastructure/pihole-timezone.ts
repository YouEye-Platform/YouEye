/**
 * Pi-hole's time zone (`environment.TZ` of its container) follows the box's (`readPlatformTimezone`), so its own
 * schedule (the weekly list update, the nightly log rotation) and its log times run on it:
 *  - a deploy makes it with the box's zone (`piholeManifest`);
 *  - a System update writes it after the rebuild, before Pi-hole's first start (`setPiholeTimezoneBeforeStart`):
 *    the rebuild keeps the container's old config;
 *  - the update window moves it after a zone change, or on a box that updated with Pi-hole on another zone
 *    (`movePiholeToTimezone`, from timezone-move.ts). Never at once: its restart drops the home network's DNS for some
 *    seconds, and nothing in it needs the zone sooner.
 * Each write uses the restart mark of the apps' environment writes (`ENV_RESTART_PENDING`, propagation.ts), so a write
 * whose restart never happened is finished the next night.
 */

import { incusRequest } from '@/lib/incus/server';
import { waitForIncusOperation } from '@/lib/incus/operations';
import { containerState, restartContainer, startContainer, waitForRunning } from '@/lib/incus/snapshot';
import { ENV_RESTART_PENDING, clearEnvRestartPending, writeContainerEnvironment } from '@/lib/market/propagation';
import { withPlatformLifecycle } from '@/lib/market/update-admission';
import { readPlatformTimezone } from '@/lib/updates/auto-settings';
import { waitForPiHole } from './health-checks';
import { systemContainerBusy, withSystemContainerLock } from './system-container-lock';
import { SYSTEM_IMAGES } from './system-images';

const TZ_KEY = 'environment.TZ';
const PIHOLE = SYSTEM_IMAGES.pihole.containerName;

/**
 * A stopped Pi-hole (rebuilt, not started yet) gets the box's zone, with no restart owed: its first start reads it.
 * Returns the zone written.
 */
export async function setPiholeTimezoneBeforeStart(containerName = PIHOLE): Promise<string> {
  const zone = await readPlatformTimezone();
  // An empty value unsets the key.
  const patched = await incusRequest('PATCH', `/1.0/instances/${encodeURIComponent(containerName)}`,
    { config: { [TZ_KEY]: zone, [ENV_RESTART_PENDING]: '' } });
  await waitForIncusOperation(patched, 60, `${containerName} time zone`);
  return zone;
}

/** Pi-hole holds `zone`, with no restart owed. A box with no Pi-hole has nothing to move. */
export async function piholeHoldsTimezone(zone: string, containerName = PIHOLE): Promise<boolean> {
  const instance = await incusRequest<{ config?: Record<string, string> }>(
    'GET', `/1.0/instances/${encodeURIComponent(containerName)}`);
  if (instance.type === 'error' || instance.error) {
    if (instance.error_code === 404 || /not found/i.test(String(instance.error ?? ''))) return true;
    throw new Error(`${containerName}: ${instance.error || instance.status}`);
  }
  const config = instance.metadata?.config ?? {};
  return config[TZ_KEY] === zone && config[ENV_RESTART_PENDING] !== '1';
}

/**
 * Starts Pi-hole again when a restart left it stopped (the stop went, the start did not): it is the home network's
 * DNS. Never throws; Spine's host address check starts it too.
 */
async function startIfStopped(containerName: string): Promise<void> {
  try {
    if (await containerState(containerName) !== 'Stopped') return;
    await startContainer(containerName, { reason: 'time zone move' });
    await waitForRunning(containerName, 60);
  } catch (error) {
    console.warn(`[timezone] ${containerName} could not be started again after its restart failed:`, error);
  }
}

/**
 * Writes `zone` to Pi-hole and restarts it, as a System update does. It holds the platform lifecycle (a core update
 * and Spine's Control Panel restart wait for it) and Pi-hole itself (system-container-lock.ts: a System update of
 * Pi-hole and a core backup or restore wait for it); while a System update of Pi-hole runs it does nothing and
 * throws, and the next night tries again. 'restarted': it runs on the zone and answers; 'stopped': it was stopped and
 * reads the zone at its next start (Spine starts it); 'held': it held the zone once it had Pi-hole, so nothing was done. Throws what went wrong; a running Pi-hole is never left stopped,
 * and a restart that never happened stays owed (the mark) for the next night.
 */
export async function movePiholeToTimezone(zone: string, containerName = PIHOLE): Promise<'restarted' | 'stopped' | 'held'> {
  if (systemContainerBusy(containerName)) throw new Error('Pi-hole is busy (a System update of it, or a backup or restore of the platform)');
  return withPlatformLifecycle(() => withSystemContainerLock(containerName, async () => {
    // An update that took Pi-hole meanwhile (and was waited for) may have written the zone already: no restart then.
    if (await piholeHoldsTimezone(zone, containerName)) return 'held';
    await writeContainerEnvironment(containerName, { [TZ_KEY]: zone });
    const state = await containerState(containerName);
    if (state === 'Stopped') {
      await clearEnvRestartPending(containerName);
      return 'stopped';
    }
    if (state !== 'Running') throw new Error(`it is ${state}; it takes ${zone} at its next restart`);
    try {
      await restartContainer(containerName, { timeoutSec: 60, reason: 'time zone move' });
      await waitForRunning(containerName, 60);
    } catch (error) {
      await startIfStopped(containerName);
      throw error;
    }
    await clearEnvRestartPending(containerName);
    if (!await waitForPiHole(containerName)) throw new Error(`it restarted on ${zone}, but its DNS did not answer within 3 minutes`);
    return 'restarted';
  }));
}
