/**
 * Restarting one container from Settings: one way per kind (inventory.ts `restart`), always under the locks an
 * install, an update, a backup and a System update hold. Busy after a user's wait: the callers answer 409.
 */
import { restartAppContainer } from '@/lib/apps/lifecycle';
import { getInstanceState, updateInstanceState } from '@/lib/incus/server';
import { SystemContainerBusyError, withSystemContainerLock } from '@/lib/infrastructure/system-container-lock';
import { AppLifecycleBusyError, USER_OPERATION_LOCK_WAIT_MS, anyAppHeld, withContainerLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { DEFAULT_PROJECT } from './inventory';
import { YOUEYE_PARTS, type PartDefinition } from './parts';

export type RestartRefusal = 'restarts_itself' | 'app_off' | 'not_running' | 'not_restarted_here';

/** Not restarted from here, and why; nothing was changed. */
export class RestartRefusedError extends Error {
  constructor(readonly code: RestartRefusal, message: string) {
    super(message);
    this.name = 'RestartRefusedError';
  }
}

/** `scheduled`: the Control Panel, a few seconds after its answer. */
export interface RestartResult { status: 'running' | 'starting' | 'scheduled'; started?: true }

/** The YouEye part Settings restarts under this slug (`/api/health/services/<slug>/restart`). */
export function restartablePart(slug: string): PartDefinition | undefined {
  return YOUEYE_PARTS.find((part) => part.restart === slug);
}

async function isRunning(container: string): Promise<boolean> {
  return ((await getInstanceState(container)).metadata as { status?: string } | undefined)?.status === 'Running';
}

/** An app is being installed, updated, restored or removed. */
class AppAtWorkError extends Error {}

/**
 * Runs `work` on a part of YouEye while no operation on any app runs and none can start: an install or an update may
 * be in the middle of the shared database, the web addresses or the names. Busy after a user's wait.
 */
async function whileNoAppIsAtWork<T>(container: string, work: () => Promise<T>, waitMs: number): Promise<T> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      // The admission held for the container keeps every app operation from starting until this one is done.
      return await withUserOperationLockWait(() => withContainerLifecycle(container, () => {
        if (anyAppHeld()) throw new AppAtWorkError();
        return withSystemContainerLock(container, work, { wait: false });
      }));
    } catch (error) {
      if (error instanceof SystemContainerBusyError) throw new AppLifecycleBusyError(error);
      if (!(error instanceof AppAtWorkError)) throw error;
      if (Date.now() >= until) throw new AppLifecycleBusyError(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Restarts a YouEye part, or starts it when it is stopped. */
export async function restartPart(part: PartDefinition, waitMs = USER_OPERATION_LOCK_WAIT_MS): Promise<RestartResult> {
  const { container } = part;
  return whileNoAppIsAtWork(container, async (): Promise<RestartResult> => {
    // Spine makes these three: it restarts them itself and answers once they work again.
    if (part.part === 'control-panel' || part.part === 'dashboard' || part.part === 'id') {
      const { spineClient } = await import('@/lib/spine/client');
      if (part.part === 'dashboard') await spineClient.ensureCoreUI({ start: true, restart: true });
      else if (part.part === 'id') await spineClient.restartIdentity();
      else {
        await spineClient.restartControl(5); // after this answer
        return { status: 'scheduled' };
      }
      return { status: 'running' };
    }
    const started = !await isRunning(container);
    await updateInstanceState(container, started ? 'start' : 'restart');
    await repairRoute(container);
    return { status: await isRunning(container) ? 'running' : 'starting', ...(started ? { started: true as const } : {}) };
  }, waitMs);
}

/** The route guard waits for the locks held here, so the default route is checked at once, as after an app's restart. */
async function repairRoute(container: string): Promise<void> {
  try {
    const { repairDefaultRouteAfterStart } = await import('@/lib/incus/default-route-repair');
    await repairDefaultRouteAfterStart(container, 'restart from Settings');
  } catch (error) {
    console.warn(`[default-route] default route check of ${container} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Restarts the container in the way of its kind; null: the box has no such container. */
export async function restartContainer(project: string, name: string): Promise<RestartResult | null> {
  const { readInventory } = await import('./read');
  const entry = (await readInventory(true)).inventory.containers.find((container) => container.project === project && container.name === name);
  if (!entry || entry.state === 'missing') return null;
  if (project === DEFAULT_PROJECT && entry.kind === 'youeye') {
    const part = YOUEYE_PARTS.find((candidate) => candidate.container === name);
    if (part?.restart) return restartPart(part);
    throw new RestartRefusedError('restarts_itself', `YouEye restarts ${name} itself when it needs to.`);
  }
  if (entry.restart === 'off') throw new RestartRefusedError('app_off', 'The app is turned off. Turn it on in its settings.');
  if ((entry.restart !== 'yes' && entry.restart !== 'not-running') || entry.kind !== 'app') throw new RestartRefusedError('not_restarted_here', `YouEye doesn't restart ${name}.`);
  return withUserOperationLockWait(() => withContainerLifecycle(name, async (): Promise<RestartResult> => {
    // Under its app's lock now: what was true before the wait may not be any more.
    const done = await restartAppContainer(entry.appId!, name);
    if (done === 'off') throw new RestartRefusedError('app_off', 'The app is turned off. Turn it on in its settings.');
    if (done === 'not-running') throw new RestartRefusedError('not_running', 'The container is not running. YouEye starts it again by itself; the app can also be restarted in its settings.');
    return { status: 'running' };
  }));
}
