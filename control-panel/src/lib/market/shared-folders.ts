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
  /** Instances Incus says mount it that no installed app names (normally none). */
  mountedBy: string[];
}

export class SharedFolderRefusedError extends Error {
  constructor(message: string, readonly status = 409) { super(message); this.name = 'SharedFolderRefusedError'; }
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
  const folders: SharedFolder[] = [];
  for (const volume of volumes) {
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
      mountedBy: volume.usedBy.filter(name => !containers.has(name)).sort(),
    });
  }
  return folders;
}

/** Why `folder` can't be deleted now, or null when nothing uses it. */
export function sharedFolderInUse(folder: SharedFolder): string | null {
  if (folder.apps.length) return `${folder.name} is used by ${folder.apps.join(', ')}; remove ${folder.apps.length === 1 ? 'that app' : 'those apps'} first`;
  if (folder.mountedBy.length) return `${folder.name} is mounted by ${folder.mountedBy.join(', ')}`;
  if (folder.keptBy.length) return `${folder.name} is counted by the kept data of ${folder.keptBy.join(', ')}; delete that kept data first`;
  return null;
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
    throw new SharedFolderRefusedError(`An install is running (${installing().join(', ')}); try again when it finishes`);
  }
  const { withRestoreLock } = await import('@/lib/backup/platform-backup');
  let entered = false;
  try {
    return await withRestoreLock(() => { entered = true; return deleteUnderOperationLock(name, installing); });
  } catch (error) {
    if (!entered && isAppUpdateExecutorLockBusy(error)) {
      throw new SharedFolderRefusedError('A backup or restore is running; try again when it finishes');
    }
    throw error;
  }
}

async function deleteUnderOperationLock(name: string, installing: () => string[]): Promise<{ name: string; sizeBytes: number | null }> {
  return withAppInventory(async () => {
    if (installing().length) {
      throw new SharedFolderRefusedError(`An install is running (${installing().join(', ')}); try again when it finishes`);
    }
    const matches = (await listSharedFolders()).filter(candidate => candidate.name === name);
    if (matches.length === 0) throw new SharedFolderRefusedError(`Shared folder ${name} was not found`, 404);
    if (matches.length > 1) throw new SharedFolderRefusedError(`Shared folder ${name} is on more than one storage location`);
    const [folder] = matches;
    const reason = sharedFolderInUse(folder);
    if (reason) throw new SharedFolderRefusedError(reason);
    const store = appUpdateJournalStore();
    const remove = () => store.withAdmission(async () => {
      if (store.isReserved({ kind: 'volume', scope: folder.pool, name: folder.volume, ownerAppId: 'shared-folders', mutable: true })) {
        throw new SharedFolderRefusedError(`${name} is held by an unfinished app update`);
      }
      // An update may add a shared folder (it makes or finds the folder, then mounts it): while any app update is
      // open, the folder may be about to be used, so none is deleted.
      const updating = (await listInstalledApps()).map(app => app.appId)
        .filter(appId => store.isReserved({ kind: 'app', scope: 'market', name: appId, ownerAppId: appId, mutable: false }));
      if (updating.length) {
        throw new SharedFolderRefusedError(`An app update is running (${updating.join(', ')}); try again when it finishes`);
      }
      await deleteSharedFolderVolume(folder.pool, folder.name);
    });
    // Admission is held only for moments by others; wait for it a little rather than fail.
    for (let attempt = 0; ; attempt += 1) {
      try { await remove(); break; } catch (error) {
        if (!isAppUpdateExecutorLockBusy(error) || attempt >= 40) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    return { name, sizeBytes: folder.sizeBytes };
  });
}
