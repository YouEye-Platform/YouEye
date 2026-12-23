import { listSharedFolderVolumes, listStorageLocations, SharedFolderUnavailableError, unreachableAppStorage } from '@/lib/market/storage';

/**
 * Before a restore changes anything: refuses while a volume it would put back is on a storage location the box has but
 * can't read (an unplugged drive). Its data is still on that drive: put on internal storage instead, the box would hold
 * it twice, and the newer copy would be the one left behind. A location the box never had (another box's backup) is not
 * one of these: its volumes come back on internal storage.
 *
 * `what` names the app in the refusal. A shared folder counts where the box has it now, not where the backup had it.
 */
export async function assertStorageConnected(what: string, volumes: unknown): Promise<void> {
  const listed = (Array.isArray(volumes) ? volumes : [])
    .filter((volume): volume is { pool?: unknown; sharedGroup?: unknown } => Boolean(volume) && typeof volume === 'object');
  if (!listed.length) return;
  const disconnected = await unreachableAppStorage(await listStorageLocations());
  if (listed.some((volume) => !volume.sharedGroup && disconnected.includes(String(volume.pool)))) {
    throw new Error(`${what} is on storage that isn't connected; connect it first`);
  }
  const groups = [...new Set(listed.map((volume) => volume.sharedGroup).filter((group): group is string => typeof group === 'string' && !!group))];
  if (!groups.length) return;
  const folders = await listSharedFolderVolumes({ sizes: false });
  for (const group of groups) {
    const mine = folders.filter((folder) => folder.group === group);
    if (mine.some((folder) => folder.available !== false)) continue;
    if (mine.length) throw new Error(`The shared folder ${group} is on storage that isn't connected; connect it first`);
    // Nobody knows of it, and a location that may hold it can't be read: the app's install would refuse as well.
    if (disconnected.length) throw new SharedFolderUnavailableError(group, disconnected);
  }
}
