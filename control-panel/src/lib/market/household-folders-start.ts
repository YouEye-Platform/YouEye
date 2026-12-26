/**
 * Household folders at the Control Panel's start (docs/market.md "Household folders"):
 *
 * - The record is rebuilt additively from the install records (a settings restore from before it loses nothing), and
 *   its names, icons, people and working follow the official Market's dictionary.
 * - Each installed app's places are made again (Spine's places route): Incus makes a place that is gone when the
 *   container starts, root-owned 0711, and the route gives it the household's mode and access. An app that mounts a
 *   place alone which has become a link or a file is stopped, with the place kept in its record for Settings (its next
 *   start is refused with the same reason); one that should run and did not start is started again. Both follow the
 *   app's record as it is then, not as it was listed: one its owner turned off meanwhile stays off. They wait until the
 *   box has started its containers (`box-ready.ts`, 15 minutes at most): Incus starts the apps itself, and a start or
 *   stop asked for before could give up while Incus holds it.
 *
 * In the background, once per start; an app that can't be read is skipped and named in the log.
 */
import type { InstallMetadata } from './types';
import type { RefusedPlace } from './household-folders';

export interface HouseholdStartDeps {
  apps(): Promise<InstallMetadata[]>;
  /** Make the app's places; throws a HouseholdPlaceRefusedError when one it mounts alone is a link or not a folder. */
  places(app: InstallMetadata): Promise<void>;
  /** The app's record as it is now; null when it is gone. */
  current(appId: string): Promise<InstallMetadata | null>;
  /** Holds the app while `work` reads its record and acts on it. */
  hold(appId: string, work: () => Promise<void>): Promise<void>;
  status(appId: string): Promise<string>;
  start(appId: string): Promise<void>;
  stop(appId: string, refused: RefusedPlace): Promise<void>;
  /** The record pass (rebuild and names), under the app inventory lock. */
  record(apps: InstallMetadata[]): Promise<void>;
  /** One quick look: the box has started what it starts itself. */
  boxReady(): Promise<boolean>;
  /** The containers Incus has yet to start by itself; those it could not start stay in it. */
  pendingStarts(): Promise<string[]>;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

const READY_LOOK_MS = 5_000;
const READY_LOOKS = 180; // 15 minutes
/** Incus has given up on a container it did not start for this long (it tries 3 times, 5 s apart). */
const STALLED_LOOKS = 12;

async function waitForBox(use: HouseholdStartDeps): Promise<void> {
  let before = '';
  let same = 0;
  for (let look = 0; look < READY_LOOKS; look++) {
    if (await use.boxReady().catch(() => false)) return;
    // What is still to start may be the very app this pass is to start.
    const pending = (await use.pendingStarts().catch(() => [])).join(' ');
    same = pending && pending === before ? same + 1 : 0;
    if (same >= STALLED_LOOKS) return;
    before = pending;
    await use.sleep(READY_LOOK_MS);
  }
  use.log('the box did not finish starting in 15 minutes; going on');
}

async function serverDeps(): Promise<HouseholdStartDeps> {
  const { listReadableInstalledApps, readInstallMetadata } = await import('./metadata');
  const { withAppLifecycle } = await import('./update-admission');
  const folders = await import('./household-folders');
  return {
    apps: listReadableInstalledApps,
    places: (app) => folders.makeHouseholdPlaces(app.householdFolders ?? [], app.storageVolumes ?? []),
    current: readInstallMetadata,
    hold: (appId, work) => withAppLifecycle(appId, work),
    status: async (appId) => (await (await import('@/lib/apps/lifecycle')).controlInstalledApp(appId, 'status', 'household-folders')).status,
    start: async (appId) => { await (await import('@/lib/apps/lifecycle')).controlInstalledApp(appId, 'start', 'household-folders', { automatic: true }); },
    stop: async (appId, refusedPlace) => { await (await import('@/lib/apps/lifecycle')).controlInstalledApp(appId, 'stop', 'household-folders', { automatic: true, refusedPlace }); },
    record: async (apps) => {
      const { withAppInventory } = await import('./update-admission');
      const { officialDictionary } = await import('./catalog');
      const official = await officialDictionary();
      await withAppInventory(() => folders.updateHouseholdRecord((current) => {
        const rebuilt = folders.rebuildHouseholdRecord(current, apps, official);
        const named = folders.refreshRecordedNames(rebuilt ?? current, official);
        return named ?? rebuilt;
      }));
    },
    boxReady: async () => (await import('./box-ready')).boxReady(),
    pendingStarts: async () => (await import('./box-ready')).pendingStarts(),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }),
    log: (line) => console.log(`[household-folders] ${line}`),
  };
}

/** The place that is a link or not a folder, as opposed to Spine being unreachable (null). */
function placeRefused(error: unknown): RefusedPlace | null {
  return error instanceof Error && error.name === 'HouseholdPlaceRefusedError' ? (error as Error & { refused: RefusedPlace }).refused : null;
}

/** Installed and not turned off, by its record. */
function shouldRun(app: InstallMetadata | null): boolean {
  return app !== null && app.lifecycleState !== 'installing' && app.enabled !== false && app.desiredState !== 'stopped';
}

/** The pass; returns what it did per app (for the log and the specs). */
export async function householdFoldersAtStart(deps?: HouseholdStartDeps): Promise<Record<string, 'made' | 'started' | 'stopped' | 'failed'>> {
  const use = deps ?? await serverDeps();
  const apps = await use.apps();
  const done: Record<string, 'made' | 'started' | 'stopped' | 'failed'> = {};
  try {
    await use.record(apps);
  } catch (error) {
    use.log(`the record could not be rebuilt: ${error instanceof Error ? error.message : String(error)}`);
  }
  const stops: [InstallMetadata, RefusedPlace, unknown][] = [];
  const starts: InstallMetadata[] = [];
  for (const app of apps) {
    if (!app.householdFolders?.length || app.lifecycleState === 'installing') continue;
    try {
      await use.places(app);
      done[app.appId] = 'made';
      if (shouldRun(app)) starts.push(app);
    } catch (error) {
      done[app.appId] = 'failed';
      const refused = placeRefused(error);
      // One the owner turned off stays as it is: its next start says why.
      if (refused) { if (shouldRun(app)) stops.push([app, refused, error]); }
      else use.log(`${app.appId}: its places could not be made: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (stops.length + starts.length > 0) await waitForBox(use);
  for (const [app, refused, error] of stops) {
    await use.hold(app.appId, async () => {
      if (!shouldRun(await use.current(app.appId))) return;
      use.log(`${app.appId} stopped: ${error instanceof Error ? error.message : String(error)}`);
      done[app.appId] = 'stopped';
      await use.stop(app.appId, refused);
    }).catch((stopError) => use.log(`${app.appId} could not be stopped: ${String(stopError)}`));
  }
  for (const app of starts) {
    try {
      if (await use.status(app.appId) === 'running') continue;
      await use.hold(app.appId, async () => {
        // Turned off or removed since the list was read: left alone.
        if (!shouldRun(await use.current(app.appId)) || await use.status(app.appId) === 'running') return;
        await use.start(app.appId);
        done[app.appId] = 'started';
        use.log(`${app.appId} started again after its places were made`);
      });
    } catch (error) {
      use.log(`${app.appId} could not be started: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return done;
}

/** In the background; one try per start (the next start, or a start from Settings, makes the places again). */
export function startHouseholdFoldersPass(): void {
  void householdFoldersAtStart().catch((error) => console.error('[household-folders] the start pass failed:', error));
}
