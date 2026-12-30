/**
 * Restoring a shared folder from a recovery point, only when the owner picks it. The copy is the set's own
 * `youeye/shared/<group>/` entry or, for a set made before shared folders had their own entry, the first archive of
 * an app that used the folder (an app's backup then held its shared folders). Every picked folder's copy is
 * decrypted and checked before the restore changes anything; the swap comes after the apps and the core.
 */
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spineClient } from '@/lib/spine/client';
import { stagingFreeBytes } from '@/lib/spine/free-space';
import type { InstallMetadata, StorageVolumeMeta } from '@/lib/market/types';
import { withAppInventory, withAppLifecycles } from '@/lib/market/update-admission';
import { isAppUpdateExecutorLockBusy } from '@/lib/market/update-executor-lock';
import type { BackupEventCallback, ExternalRecoveryPoint, SharedFolderNotRestored } from './types';
import { BACKUP_STAGING_ROOT, runningContainers } from './workspace';

const STAGING_BASE = path.join(BACKUP_STAGING_ROOT, 'restore');
const GROUP = /^[a-z0-9][a-z0-9-]{0,52}$/;
const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

function appsOn(installed: InstallMetadata[], group: string): string[] {
  return installed.filter(meta => (meta.storageVolumes ?? []).some(volume => volume.sharedGroup === group))
    .map(meta => meta.appId).sort();
}

export interface RestorableSharedFolder {
  name: string;
  /** For a point made before shared folders had their own entry: the app whose backup the copy comes from. */
  fromApp?: string;
  /** Installed apps that mount it: they are stopped while it is restored. */
  apps: string[];
  /** False when the box has no such folder now (the restore dialog picks it); absent when not known. */
  onBox?: boolean;
}

/**
 * The shared folders a recovery point can give back: those it lists, or for an older point (no list), the shared
 * folders its apps use on this box now, each from the first of those apps' backups.
 */
export function restorableSharedFolders(point: Pick<ExternalRecoveryPoint, 'apps' | 'shared_folders'>,
  installed: InstallMetadata[], liveGroups?: ReadonlySet<string>): RestorableSharedFolder[] {
  if (Array.isArray(point.shared_folders)) {
    return point.shared_folders.filter(name => GROUP.test(name)).sort()
      .map(name => ({ name, apps: appsOn(installed, name), ...(liveGroups ? { onBox: liveGroups.has(name) } : {}) }));
  }
  const groups = new Set(installed.filter(meta => (point.apps ?? []).includes(meta.appId))
    .flatMap(meta => (meta.storageVolumes ?? []).map(volume => volume.sharedGroup))
    .filter((group): group is string => typeof group === 'string' && GROUP.test(group)));
  return [...groups].sort().map(name => {
    const apps = appsOn(installed, name);
    return { name, fromApp: apps.find(appId => (point.apps ?? []).includes(appId)), apps,
      ...(liveGroups ? { onBox: liveGroups.has(name) } : {}) };
  });
}

/** Checks a restore request's `sharedFolders`: valid names, each once. */
export function parseSharedFolderSelection(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || value.some(name => typeof name !== 'string' || !GROUP.test(name))) return null;
  return new Set(value).size === value.length ? [...value as string[]] : null;
}

export interface SharedFolderSource {
  group: string;
  /** The folder's own entry, or an app's archive (a set made before). */
  from: { kind: 'shared' } | { kind: 'app'; appId: string };
  archivePath: string;
}

function newestArchive(directory: string): string | null {
  if (!existsSync(directory)) return null;
  const archives = readdirSync(directory).filter(file => file.endsWith('.tar.enc')).sort().reverse();
  return archives[0] ? path.join(directory, archives[0]) : null;
}

/**
 * Where the set may hold `group`, in the order to try: its own entry; for a set made before (its record has no
 * `sharedFolders`), the archives of the apps that use the folder on this box now. A set made since that does not
 * list the folder holds none (its apps' archives leave shared folders out).
 */
export async function sharedFolderSources(backupPath: string, group: string, installed: InstallMetadata[]): Promise<SharedFolderSource[]> {
  if (!GROUP.test(group)) throw new Error('Shared folder name is invalid');
  const own = newestArchive(path.join(backupPath, 'youeye', 'shared', group));
  if (own) return [{ group, from: { kind: 'shared' }, archivePath: own }];
  const record = JSON.parse(await readFile(path.join(backupPath, 'backup-set.json'), 'utf8').catch(() => '{}')) as { sharedFolders?: unknown };
  if (Array.isArray(record.sharedFolders)) return [];
  return appsOn(installed, group).filter(appId => APP_ID.test(appId)).flatMap(appId => {
    const archive = newestArchive(path.join(backupPath, 'youeye', 'apps', appId));
    return archive ? [{ group, from: { kind: 'app' as const, appId }, archivePath: archive }] : [];
  });
}

export interface PreparedSharedFolder {
  group: string;
  stagingDir: string;
  from: SharedFolderSource['from'];
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** Whether a decrypted archive is a copy of `group`: its own entry, or an app's backup whose install record lists it. */
async function holdsCopy(stagingDir: string, source: SharedFolderSource): Promise<boolean> {
  const volumeName = `ye-shared-${source.group}`;
  const recovery = await readJson(path.join(stagingDir, 'incus', 'recovery.json'));
  const volumes = Array.isArray(recovery?.volumes) ? recovery.volumes as Array<Record<string, unknown>> : [];
  if (!volumes.some(volume => volume?.name === volumeName)) return false;
  if (source.from.kind === 'shared') {
    const meta = await readJson(path.join(stagingDir, 'shared-meta.json'));
    return meta?.schema === 'youeye.backup.shared-meta.v1' && meta.group === source.group;
  }
  const meta = await readJson(path.join(stagingDir, 'backup-meta.json'));
  const install = await readJson(path.join(stagingDir, 'install.json'));
  const listed = Array.isArray(install?.storageVolumes) ? install.storageVolumes as Array<Record<string, unknown>> : [];
  return meta?.appId === source.from.appId
    && listed.some(volume => volume?.sharedGroup === source.group && volume?.name === volumeName);
}

/** Why a folder's restore was refused before anything changed: no room on Data, no copy of it in the set, or the folder
 * is on storage that isn't connected. */
export class SharedFolderRestoreRefusedError extends Error {
  constructor(readonly code: 'no-space' | 'no-copy' | 'not-connected', message: string) { super(message); this.name = 'SharedFolderRestoreRefusedError'; }
}

/**
 * The box's shared folder and the storage location its copy goes to: the folder's own, internal storage when the box has
 * none of this name. Refused while the folder's location isn't connected (a copy elsewhere would be a second folder of
 * the same name), and when the box can't tell where it is.
 */
async function sharedFolderPlace(group: string) {
  const { listSharedFolderVolumes } = await import('@/lib/market/storage');
  const live = (await listSharedFolderVolumes({ sizes: false })).filter(volume => volume.group === group);
  if (live.length > 1) throw new Error(`${group} is on more than one storage location`);
  if (live[0]?.available === false) {
    throw new SharedFolderRestoreRefusedError('not-connected', `The shared folder ${group} is on storage that isn't connected; connect it first`);
  }
  if (!live[0]) await (await import('@/lib/storage-places')).readStoragePlaces();
  return { folder: live[0] ?? null, pool: live[0]?.pool ?? 'default' };
}

/**
 * Decrypts the copy of each picked folder and checks it, before the restore changes anything. Refuses, naming the
 * folder, when the set holds no copy of one or while it is on storage that isn't connected. The caller removes the returned staging (discardSharedFolderCopies).
 */
export async function prepareSharedFolderCopies(
  config: { backupPath: string; passphrase: string; groups: string[]; installed: InstallMetadata[] },
  onEvent: BackupEventCallback,
  free: () => Promise<number> = restoreFreeBytes,
): Promise<PreparedSharedFolder[]> {
  const { readBackupEncryption } = await import('./full-restore');
  const prepared: PreparedSharedFolder[] = [];
  try {
    for (const group of config.groups) {
      await sharedFolderPlace(group);
      let found: PreparedSharedFolder | null = null;
      for (const source of await sharedFolderSources(config.backupPath, group, config.installed)) {
        onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: 'shared-folder',
          message: source.from.kind === 'shared' ? `Decrypting the backup of the shared folder ${group}`
            : `Decrypting ${source.from.appId}'s backup for the shared folder ${group}`, progress: 2 });
        const shortfall = await restoreSpaceShortfall(group, source.archivePath, free);
        if (shortfall) throw new SharedFolderRestoreRefusedError('no-space', `${shortfall}; nothing was restored`);
        const stagingDir = path.join(STAGING_BASE, `shared-${group}-${randomUUID()}`);
        await mkdir(stagingDir, { recursive: true, mode: 0o700 });
        try {
          await spineClient.restoreArchive({ archive_path: source.archivePath, passphrase: config.passphrase,
            staging_dir: stagingDir, encryption: readBackupEncryption(config.backupPath) });
          if (await holdsCopy(stagingDir, source)) {
            found = { group, stagingDir, from: source.from };
            break;
          }
        } catch (error) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (!found) {
        throw new SharedFolderRestoreRefusedError('no-copy', `This recovery point holds no copy of the shared folder ${group}; nothing was restored`);
      }
      prepared.push(found);
    }
    return prepared;
  } catch (error) {
    await discardSharedFolderCopies(prepared);
    throw error;
  }
}

const GIB = 1024 ** 3;

/** Free space on Data outside the system reserve: the restore may not use the room kept for the running box. */
async function restoreFreeBytes(): Promise<number> {
  await mkdir(STAGING_BASE, { recursive: true, mode: 0o700 });
  return stagingFreeBytes(STAGING_BASE);
}

/**
 * Whether Data has room to restore a folder from an archive: its decrypted copy stays in staging until the swap,
 * the import makes a second copy next to the live folder, and the files may take more room than the packed archive;
 * and a margin so the box keeps working. Null when it has room, else why not.
 */
async function restoreSpaceShortfall(group: string, archivePath: string, free: () => Promise<number>): Promise<string | null> {
  const needed = (await stat(archivePath)).size * 3 + GIB;
  const available = await free();
  if (available >= needed) return null;
  const gib = (bytes: number) => `${Math.max(0.1, bytes / GIB).toFixed(1)} GB`;
  return (await import('./leftovers')).withRestoreCopiesHint(
    `Not enough free space on Data to restore the shared folder ${group} (needs about ${gib(needed)}, ${gib(available)} free)`);
}

/** The shared folders a set holds its own copy of: its record's `sharedFolders` (none for a set made before). */
export async function setSharedFolders(backupPath: string): Promise<string[]> {
  const record = await readJson(path.join(backupPath, 'backup-set.json'));
  const listed = Array.isArray(record?.sharedFolders) ? record.sharedFolders : [];
  return [...new Set(listed.filter((name): name is string => typeof name === 'string' && GROUP.test(name)))].sort();
}

/**
 * Gives back every shared folder a set holds its own copy of, after its apps (the setup wizard's restore onto a new
 * box: the apps' installs made the folders empty, as the apps' archives leave them out). A set made before holds
 * none of its own; its apps' archives brought the folders back with them.
 *
 * Each folder on its own, and one that can't be restored (no room on Data, a damaged copy, a failed swap) never
 * fails the rest: it is returned with its reason, stays as the install made it (empty), and the owner can restore it
 * later from Settings → Backup.
 */
export async function restoreSetSharedFolders(config: { backupPath: string; passphrase: string },
  onEvent: BackupEventCallback,
  free?: () => Promise<number>): Promise<{ restored: string[]; notRestored: SharedFolderNotRestored[] }> {
  const groups = await setSharedFolders(config.backupPath);
  const restored: string[] = [];
  const notRestored: SharedFolderNotRestored[] = [];
  if (!groups.length) return { restored, notRestored };
  const { listInstalledApps } = await import('@/lib/market/metadata');
  for (const group of groups) {
    let copies: PreparedSharedFolder[] = [];
    try {
      copies = await prepareSharedFolderCopies({ ...config, groups: [group], installed: await listInstalledApps() }, onEvent, free);
      await restoreSharedFolders(copies, onEvent);
      restored.push(group);
    } catch (error) {
      const reason = error instanceof SharedFolderRestoreRefusedError ? error.code : 'failed';
      notRestored.push({ group, reason });
      console.warn(`[restore] the shared folder ${group} was not restored (${reason})`);
      onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: 'shared-folder',
        message: `The shared folder ${group} was not restored; restore it later from Settings → Backup` });
    } finally {
      await discardSharedFolderCopies(copies);
    }
  }
  return { restored, notRestored };
}

export async function discardSharedFolderCopies(prepared: PreparedSharedFolder[]): Promise<void> {
  for (const copy of prepared) await rm(copy.stagingDir, { recursive: true, force: true }).catch(() => undefined);
}

/** The box's current identity of the share (`admission_shares`), never the backup's; null when there is none yet. */
async function currentShareIdentity(group: string): Promise<{ id: string; ownerId: string } | null> {
  const { currentShare } = await import('@/lib/admission/lookups');
  return currentShare(group);
}

/**
 * Puts each prepared copy in place of the live folder: the apps that mount it are stopped (and held from the
 * watchdog), Spine swaps the copy in (RestoreSharedFolder: the live folder is deleted only once the copy reads
 * back, any failure before that puts it back), and the apps that were running start again, also after a failure.
 * Each folder on its own; fails at the end naming every folder that was not restored.
 */
export async function restoreSharedFolders(prepared: PreparedSharedFolder[], onEvent: BackupEventCallback): Promise<void> {
  const failures: string[] = [];
  for (const copy of prepared) {
    try {
      const notStarted = await withAppInventory(() => restoreOneSharedFolder(copy, onEvent));
      if (notStarted.length) failures.push(`the shared folder ${copy.group} was restored, but ${notStarted.join(', ')} did not start again`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(error instanceof SharedFolderNotInPlaceError
        ? `the shared folder ${copy.group} was not restored; its files are kept whole and are put back at the next restore of the folder or the next start of the system service, and ${error.notStarted.join(', ')} stay off until then (${message})`
        : `the shared folder ${copy.group} was not restored and is as it was (${message})`);
    }
  }
  if (failures.length) throw new Error(failures.join('; '));
}

/** A failed restore whose live folder Spine could not put back yet: its apps are left off. */
class SharedFolderNotInPlaceError extends Error {
  constructor(message: string, readonly notStarted: string[]) { super(message); }
}

/** The instance's disk devices on the folder, as `name=source` (a failed swap may leave it without one). */
async function devicesOnFolder(name: string, pool: string, group: string): Promise<string[]> {
  const { incusRequest } = await import('@/lib/incus/server');
  const response = await incusRequest<{ devices?: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
  if (response.type === 'error') throw new Error(`${name} could not be read`);
  return Object.entries(response.metadata?.devices ?? {})
    // The source is the volume, or the volume and one folder in it (`ye-shared-media/media/movies`).
    .filter(([, device]) => device.type === 'disk' && device.source?.split('/')[0] === `ye-shared-${group}` && (device.pool ?? 'default') === pool)
    .map(([deviceName, device]) => `${deviceName}=${device.source}`);
}

/** Restores one folder; returns the instances that did not start again after it. */
async function restoreOneSharedFolder(copy: PreparedSharedFolder, onEvent: BackupEventCallback): Promise<string[]> {
  const { listInstalledApps } = await import('@/lib/market/metadata');
  const { bindSharedVolumeOwnership } = await import('@/lib/market/storage');
  const { sharedFolderContainers } = await import('./shared-backup');
  const { withContainerMaintenance } = await import('@/lib/maintenance/container-maintenance');
  const { startContainer, stopContainer } = await import('@/lib/incus/snapshot');
  const emit = (message: string) => onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: 'shared-folder', message, progress: 95 });

  const installed = await listInstalledApps();
  const apps = appsOn(installed, copy.group);
  const { folder, pool } = await sharedFolderPlace(copy.group);
  const containers = sharedFolderContainers(folder ?? { group: copy.group, usedBy: [] }, installed);
  const identity = await currentShareIdentity(copy.group);

  const { appUpdateJournalStore } = await import('@/lib/market/update-admission');
  const store = appUpdateJournalStore();
  // Drive mounts every shared folder: held under its lock first, so a keeper pass can't mount or start it meanwhile.
  const { holdDrive } = await import('@/lib/drive/keeper');
  const releaseDrive = await holdDrive();
  try {
  return await withAppLifecycles(apps, () => withContainerMaintenance(containers, async () => {
    // The apps' own locks keep their updates out; an unfinished update that reserved the folder itself refuses it.
    const reserved = () => store.withAdmission(() => store.isReserved({ kind: 'volume', scope: pool,
      name: `ye-shared-${copy.group}`, ownerAppId: 'shared-folders', mutable: true }));
    // Admission is held only for moments by others; wait for it a little rather than fail.
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (reserved()) throw new Error(`${copy.group} is held by an unfinished app update`);
        break;
      } catch (error) {
        if (!isAppUpdateExecutorLockBusy(error) || attempt >= 40) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    const running = await runningContainers(containers);
    if (running.length) emit(`Stopping ${apps.join(', ') || running.join(', ')} while the shared folder ${copy.group} is restored`);
    // An app may mount several folders of the space: after a failure each of them must be back before it starts.
    const mounted = new Map<string, string[]>();
    for (const name of running) mounted.set(name, await devicesOnFolder(name, pool, copy.group));
    let failure: unknown = null;
    try {
      for (const name of running) await stopContainer(name);
      emit(`Restoring the shared folder ${copy.group}${copy.from.kind === 'app' ? ` from ${copy.from.appId}'s backup` : ''}`);
      const result = await spineClient.restoreSharedFolder({ staging_dir: copy.stagingDir, pool, group: copy.group,
        share_id: identity?.id, data_owner_id: identity?.ownerId });
      if (result.leftover) {
        console.warn(`[restore] The shared folder ${copy.group} was restored; its replaced copy ${result.leftover} could not be deleted yet (Spine deletes it at its next start)`);
      }
      // Read back the box's share identity as an install does.
      const volume = installed.flatMap(meta => meta.storageVolumes ?? []).find(item => item.sharedGroup === copy.group);
      if (identity && volume) {
        await bindSharedVolumeOwnership({ ...volume, pool, name: `ye-shared-${copy.group}` } as StorageVolumeMeta, identity.id, identity.ownerId);
      }
    } catch (error) {
      failure = error;
    }
    const notStarted: string[] = [];
    const notInPlace: string[] = [];
    // The copy may lack a household folder an app mounts now (made after the backup): made before the app starts, or
    // Incus makes it closed to the household. An app whose folder can't be made stays off, with the reason.
    const placeless = new Map<string, string>();
    for (const meta of installed) {
      const names = meta.containers.map(container => container.containerName).filter(name => running.includes(name));
      const folders = (meta.householdFolders ?? []).filter(folder => folder.space === copy.group);
      if (!names.length || !folders.length) continue;
      try {
        const { makeHouseholdPlaces } = await import('@/lib/market/household-folders');
        await makeHouseholdPlaces(folders, [{ pool, name: `ye-shared-${copy.group}`, sharedGroup: copy.group } as StorageVolumeMeta]);
      } catch (error) {
        // After a failure the folder may not be there, or Spine may not answer: only a place that can't be one counts.
        if (failure && !(error instanceof Error && error.name === 'HouseholdPlaceRefusedError')) continue;
        for (const name of names) placeless.set(name, error instanceof Error ? error.message : String(error));
      }
    }
    for (const name of running) {
      // After a failure, an app whose folders Spine could not all put back stays off rather than start on an empty one.
      if (failure) {
        const now = await devicesOnFolder(name, pool, copy.group).catch(() => null);
        if (!now || mounted.get(name)!.some(device => !now.includes(device))) { notInPlace.push(name); continue; }
      }
      if (placeless.has(name)) { notStarted.push(`${name} (${placeless.get(name)})`); continue; }
      try { await startContainer(name); } catch { notStarted.push(name); }
    }
    if (failure && notInPlace.length) {
      throw new SharedFolderNotInPlaceError(failure instanceof Error ? failure.message : String(failure), notInPlace);
    }
    if (failure && notStarted.length) {
      throw new Error(`${failure instanceof Error ? failure.message : String(failure)}; ${notStarted.join(', ')} did not start again`);
    }
    if (failure) throw failure;
    // Another volume holds the folder now: household access is given to its files again, once its apps run (it is
    // mounted only then). It never fails the restore; the hourly pass tries again.
    const { sharedFolderRestored } = await import('@/lib/market/shared-folder-access');
    await sharedFolderRestored(pool, `ye-shared-${copy.group}`);
    emit(`The shared folder ${copy.group} was restored`);
    return notStarted;
  }, { operation: `shared-folder-restore:${copy.group}` }));
  } finally {
    releaseDrive();
  }
}
