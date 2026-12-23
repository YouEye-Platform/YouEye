/**
 * Household folders at the Control Panel's start (docs/market.md "Household folders"):
 *
 * - The record is rebuilt additively from the install records (a settings restore from before it loses nothing), and
 *   its names, icons, people and working follow the official Market's dictionary.
 * - Each installed app's places are made again (Spine's places route): Incus makes a place that is gone when the
 *   container starts, root-owned 0711, and the route gives it the household's mode and access. An app that mounts a
 *   place alone which has become a link or a file is stopped, with the place kept in its record for Settings (its next
 *   start is refused with the same reason); one that should run and did not start is started again.
 *
 * In the background, once per start; an app that can't be read is skipped and named in the log.
 */
import type { InstallMetadata } from './types';
import type { RefusedPlace } from './household-folders';

export interface HouseholdStartDeps {
  apps(): Promise<InstallMetadata[]>;
  /** Make the app's places; throws a HouseholdPlaceRefusedError when one it mounts alone is a link or not a folder. */
  places(app: InstallMetadata): Promise<void>;
  status(appId: string): Promise<string>;
  start(appId: string): Promise<void>;
  stop(appId: string, refused: RefusedPlace): Promise<void>;
  /** The record pass (rebuild and names), under the app inventory lock. */
  record(apps: InstallMetadata[]): Promise<void>;
  log(line: string): void;
}

async function serverDeps(): Promise<HouseholdStartDeps> {
  const { listReadableInstalledApps } = await import('./metadata');
  const folders = await import('./household-folders');
  return {
    apps: listReadableInstalledApps,
    places: (app) => folders.makeHouseholdPlaces(app.householdFolders ?? [], app.storageVolumes ?? []),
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
    log: (line) => console.log(`[household-folders] ${line}`),
  };
}

/** The place that is a link or not a folder, as opposed to Spine being unreachable (null). */
function placeRefused(error: unknown): RefusedPlace | null {
  return error instanceof Error && error.name === 'HouseholdPlaceRefusedError' ? (error as Error & { refused: RefusedPlace }).refused : null;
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
  for (const app of apps) {
    if (!app.householdFolders?.length || app.lifecycleState === 'installing') continue;
    try {
      await use.places(app);
      done[app.appId] = 'made';
    } catch (error) {
      const refused = placeRefused(error);
      if (refused) {
        // One the owner turned off stays as it is: its next start says why.
        if (app.enabled === false || app.desiredState === 'stopped') { done[app.appId] = 'failed'; continue; }
        use.log(`${app.appId} stopped: ${error instanceof Error ? error.message : String(error)}`);
        await use.stop(app.appId, refused).catch((stopError) => use.log(`${app.appId} could not be stopped: ${String(stopError)}`));
        done[app.appId] = 'stopped';
      } else {
        use.log(`${app.appId}: its places could not be made: ${error instanceof Error ? error.message : String(error)}`);
        done[app.appId] = 'failed';
      }
      continue;
    }
    if (app.enabled === false || app.desiredState === 'stopped') continue;
    try {
      if (await use.status(app.appId) !== 'running') {
        await use.start(app.appId);
        done[app.appId] = 'started';
        use.log(`${app.appId} started again after its places were made`);
      }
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
