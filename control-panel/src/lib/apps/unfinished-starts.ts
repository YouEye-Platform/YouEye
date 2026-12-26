/**
 * The watchdog's look at starts and stops that never finished on record (./lifecycle.ts):
 * - a start is finished once every container of the app runs, so its record says what is true;
 * - a stop of an app that is still meant to be off is asked again. While one of its containers runs, at most
 *   `STOP_TRIES` times per start of the Control Panel. A look that got as far as no container (a System update or
 *   another operation holds the app, YouEye ID does not answer) is none of them;
 * - one still "applying" that nothing works on any more is ended as interrupted: a System update is refused only while
 *   a start or stop really goes on.
 * A failure is said once.
 */
import type { InstallMetadata } from '../market/types';
import { isLockBusy } from './app-reconciler';
import { completeUnfinishedStart, completeUnfinishedStop, endInterruptedOperation, startUnfinished, stopUnfinished } from './lifecycle';

const STOP_TRIES = 3;

/** The operations whose failure was said already. */
const said = new Set<string>();
/** How often the stop of an app that still ran was asked again. */
const stopTries = new Map<string, number>();

/** An operation holds the app (or an update keeps it): its own end is written by it. */
function heldNow(error: unknown): boolean {
  return isLockBusy(error) || (error instanceof Error && error.name === 'AppLifecycleAdmissionError');
}

/** `statuses`: every container's status, as Incus listed them for this look. */
export async function completeUnfinishedStarts(apps: InstallMetadata[], statuses: ReadonlyMap<string, string>): Promise<void> {
  for (const app of apps) {
    const operation = app.lifecycleOperation;
    if (!operation || operation.state === 'completed') {
      stopTries.delete(app.appId);
      continue;
    }
    if (!app.containers?.length) continue;
    const all = (status: string) => app.containers.every((container) => statuses.get(container.containerName) === status);
    const asked = operation.desiredState === 'stopped' ? 'stop' : 'start';
    try {
      if (startUnfinished(app) && all('Running')) {
        if (await completeUnfinishedStart(app.appId)) console.log(`[app-lifecycle] ${app.appId}: runs; its unfinished start is completed`);
      } else if (stopUnfinished(app) && (all('Stopped') || (stopTries.get(app.appId) ?? 0) < STOP_TRIES)) {
        if (await completeUnfinishedStop(app.appId)) console.log(`[app-lifecycle] ${app.appId}: is off; its unfinished stop is completed`);
      }
    } catch (error) {
      if (heldNow(error)) continue;
      if (error instanceof Error && error.name === 'StopNotFinishedError' && !all('Stopped')) {
        stopTries.set(app.appId, (stopTries.get(app.appId) ?? 0) + 1);
      }
      const reason = error instanceof Error ? error.message : String(error);
      const key = `${app.appId}:${reason}`;
      if (!said.has(key)) {
        said.add(key);
        console.warn(`[app-lifecycle] ${app.appId}: its unfinished ${asked} could not be completed: ${reason}`);
      }
    }
    if (operation.state !== 'applying') continue;
    try {
      if (await endInterruptedOperation(app.appId)) console.log(`[app-lifecycle] ${app.appId}: its last ${asked} was interrupted; nothing works on it any more`);
    } catch (error) {
      if (!heldNow(error)) console.warn(`[app-lifecycle] ${app.appId}: its interrupted ${asked} could not be noted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
