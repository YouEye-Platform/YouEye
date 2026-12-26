/**
 * Shared folders (`ye-shared-<group>`, an app's `shared:` storage) belong to the household, not to one app: removing
 * an app never deletes one. This lists them with what uses them, and deletes one only when nothing does.
 */
import { getAllActiveInstalls } from './install-tracker';
import { listInstalledApps, listRetainedApps } from './metadata';
import { deleteSharedFolderVolume, listSharedFolderVolumes, sharedVolumeName } from './storage';
import { appUpdateJournalStore, withAppInventory } from './update-admission';
import { isAppUpdateExecutorLockBusy } from './update-executor-lock';
import type { InstallMetadata } from './types';
import { DRIVE_CONTAINER } from '@/lib/drive/constants';
import type { DriveRefusal } from '@/lib/drive/refusals';
import type { FolderNames } from './household-dictionary';

export interface SharedFolder {
  /** The group (`media`); the Incus volume is `ye-shared-<name>`. */
  name: string;
  pool: string;
  volume: string;
  sizeBytes: number | null;
  /** Installed apps that mount it. */
  apps: string[];
  /** Removed apps whose kept data still counts it. */
  keptBy: string[];
  /** Instances Incus says mount it that no installed app names (normally none; Drive's own mount is not counted). */
  mountedBy: string[];
  /** false: on storage that isn't connected (its size and mounts are not known then). */
  available?: false;
  /**
   * A space of the household folders (docs/market.md "Household folders"): its names and its folders' names, from the
   * box's record. Absent for a plain shared folder no dictionary names.
   */
  space?: { names: FolderNames; private?: true; folders: Array<{ kind: string; names: FolderNames }> };
}

export class SharedFolderRefusedError extends Error {
  /** `code`: why, for the page to say in the reader's language (lib/drive/refusals.ts); the message is the command's. */
  constructor(message: string, readonly status = 409, readonly code?: DriveRefusal) { super(message); this.name = 'SharedFolderRefusedError'; }
}

/** Next may bundle this module more than once, so match by name, not identity. */
export function isSharedFolderRefused(error: unknown): error is SharedFolderRefusedError {
  return error instanceof Error && error.name === 'SharedFolderRefusedError';
}

function usesGroup(meta: InstallMetadata, group: string): boolean {
  return (meta.storageVolumes ?? []).some(volume => volume.sharedGroup === group);
}

/** Apps whose admission (installed or kept data) still counts the share of `group`. */
async function shareConsumers(group: string): Promise<string[]> {
  const { shareConsumers: consumers } = await import('@/lib/admission/lookups');
  return consumers(group);
}

export async function listSharedFolders(): Promise<SharedFolder[]> {
  const [volumes, installed, retained] = await Promise.all([listSharedFolderVolumes(), listInstalledApps(), listRetainedApps()]);
  // The household folders' names; an unreadable record leaves the plain list (a delete still needs it readable).
  const { emptyHouseholdRecord, readHouseholdRecord } = await import('./household-folders');
  const household = await readHouseholdRecord().catch(() => emptyHouseholdRecord());
  const folders: SharedFolder[] = [];
  for (const volume of volumes) {
    const space = household.spaces[volume.group];
    const apps = installed.filter(meta => usesGroup(meta, volume.group)).map(meta => meta.appId).sort();
    const containers = new Set(installed.filter(meta => apps.includes(meta.appId))
      .flatMap(meta => meta.containers.map(container => container.containerName)));
    const kept = new Set([...retained.filter(meta => usesGroup(meta, volume.group)).map(meta => meta.appId),
      ...await shareConsumers(volume.group)]);
    folders.push({
      name: volume.group,
      pool: volume.pool,
      volume: volume.name,
      sizeBytes: volume.sizeBytes,
      apps,
      keptBy: [...kept].filter(appId => !apps.includes(appId)).sort(),
      // Drive mounts every shared folder for people to reach it; it lets go of one that is deleted.
      mountedBy: volume.usedBy.filter(name => !containers.has(name) && name !== DRIVE_CONTAINER).sort(),
      ...(volume.available === false ? { available: false as const } : {}),
      ...(space ? { space: { names: space.names, ...(space.private ? { private: true as const } : {}),
        folders: Object.entries(household.folders).filter(([, folder]) => folder.space === volume.group)
          .map(([kind, folder]) => ({ kind, names: folder.names })) } } : {}),
    });
  }
  return folders;
}

/** Why `folder` can't be deleted now, or null when nothing uses it. */
export function sharedFolderInUse(folder: SharedFolder): string | null {
  if (folder.available === false) return `${folder.name} is on storage that isn't connected; connect it first`;
  if (folder.apps.length) return `${folder.name} is used by ${folder.apps.join(', ')}; remove ${folder.apps.length === 1 ? 'that app' : 'those apps'} first`;
  if (folder.mountedBy.length) return `${folder.name} is mounted by ${folder.mountedBy.join(', ')}`;
  if (folder.keptBy.length) return `${folder.name} is counted by the kept data of ${folder.keptBy.join(', ')}; delete that kept data first`;
  return null;
}

/** The code of what `sharedFolderInUse` says. */
function inUseCode(folder: SharedFolder): DriveRefusal {
  if (folder.available === false) return 'storage_not_connected';
  return folder.apps.length || folder.mountedBy.length ? 'folder_in_use' : 'folder_kept';
}

/**
 * Deletes a shared folder no app uses, with all its files. Holds the backup operation lock (a backup set, which may
 * be copying the folder, and every restore hold it), then the app inventory (installs, removals and restores hold
 * it) and the update journal's admission with no app update open (an update may add a shared folder), so nothing
 * can start using the folder meanwhile. Its share identity (`admission_shares`) stays: a later install makes a new
 * empty folder under it.
 */
export async function deleteUnusedSharedFolder(name: string): Promise<{ name: string; sizeBytes: number | null }> {
  try { sharedVolumeName(name); } catch { throw new SharedFolderRefusedError('Shared folder name is invalid', 400); }
  const installing = (): string[] => getAllActiveInstalls().map(install => install.appId).sort();
  if (installing().length) {
    throw new SharedFolderRefusedError(`An install is running (${installing().join(', ')}); try again when it finishes`, 409, 'installing');
  }
  const { withRestoreLock } = await import('@/lib/backup/platform-backup');
  let entered = false;
  try {
    return await withRestoreLock(() => { entered = true; return deleteUnderOperationLock(name, installing); });
  } catch (error) {
    if (!entered && isAppUpdateExecutorLockBusy(error)) {
      throw new SharedFolderRefusedError('A backup or restore is running; try again when it finishes', 409, 'backup_running');
    }
    throw error;
  }
}

async function deleteUnderOperationLock(name: string, installing: () => string[]): Promise<{ name: string; sizeBytes: number | null }> {
  return withAppInventory(async () => {
    if (installing().length) {
      throw new SharedFolderRefusedError(`An install is running (${installing().join(', ')}); try again when it finishes`, 409, 'installing');
    }
    const matches = (await listSharedFolders()).filter(candidate => candidate.name === name);
    if (matches.length === 0) throw new SharedFolderRefusedError(`Shared folder ${name} was not found`, 404, 'no_such_folder');
    if (matches.length > 1) throw new SharedFolderRefusedError(`Shared folder ${name} is on more than one storage location`, 409, 'several_storages');
    const [folder] = matches;
    const reason = sharedFolderInUse(folder);
    if (reason) throw new SharedFolderRefusedError(reason, 409, inUseCode(folder));
    const store = appUpdateJournalStore();
    const remove = () => store.withAdmission(async () => {
      if (store.isReserved({ kind: 'volume', scope: folder.pool, name: folder.volume, ownerAppId: 'shared-folders', mutable: true })) {
        throw new SharedFolderRefusedError(`${name} is held by an unfinished app update`, 409, 'app_updating');
      }
      // An update may add a shared folder (it makes or finds the folder, then mounts it): while any app update is
      // open, the folder may be about to be used, so none is deleted.
      const updating = (await listInstalledApps()).map(app => app.appId)
        .filter(appId => store.isReserved({ kind: 'app', scope: 'market', name: appId, ownerAppId: appId, mutable: false }));
      if (updating.length) {
        throw new SharedFolderRefusedError(`An app update is running (${updating.join(', ')}); try again when it finishes`, 409, 'app_updating');
      }
      const { withoutDriveSharedFolder } = await import('@/lib/drive/folders');
      await withoutDriveSharedFolder(folder.name, () => deleteSharedFolderVolume(folder.pool, folder.name)).catch(error => {
        // Drive is being made or replaced (minutes, after a Control Panel update): no wait here, inside the admission.
        if (error instanceof Error && error.name === 'DriveBusyError') throw new SharedFolderRefusedError(error.message, 409, 'setting_up');
        throw error;
      });
    });
    // Admission is held only for moments by others; wait for it a little rather than fail.
    for (let attempt = 0; ; attempt += 1) {
      try { await remove(); break; } catch (error) {
        if (!isAppUpdateExecutorLockBusy(error) || attempt >= 40) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    // The household folders in it go with it (a later app that declares one makes it again, empty), and so does who
    // could see them.
    const { forgetSpace, readHouseholdRecord, updateHouseholdRecord } = await import('./household-folders');
    const { forgetLibraryFolders } = await import('@/lib/drive/service');
    const recorded = await readHouseholdRecord();
    await forgetLibraryFolders(Object.keys(recorded.folders).filter(kind => recorded.folders[kind].space === name));
    await updateHouseholdRecord(record => record.spaces[name] || Object.values(record.folders).some(entry => entry.space === name)
      ? forgetSpace(record, name) : null);
    return { name, sizeBytes: folder.sizeBytes };
  });
}
