/**
 * One copy of a shared folder in a backup set: `youeye/shared/<group>/`, apart from every app's archive (an app's
 * backup leaves its shared folders out, see `appBackupVolumes`). Made after the apps when the owner backs up shared
 * folders (Settings → Backup → Shared folders); the running apps that mount it are frozen while its volume is
 * snapshotted, as for an app.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spineClient } from '@/lib/spine/client';
import { stagingFreeBytes } from '@/lib/spine/free-space';
import type { InstallMetadata } from '@/lib/market/types';
import type { SharedFolderVolume } from '@/lib/market/storage';
import { withAppLifecycles } from '@/lib/market/update-admission';
import type { BackupEncryption, BackupEventCallback } from './types';
import { runWithBackupAdmission } from './admission';
import type { BackupSourceIdentity } from './compatibility';
import { BACKUP_ROOT, BACKUP_STAGING_ROOT, runningContainers } from './workspace';

const STAGING_BASE = path.join(BACKUP_STAGING_ROOT, 'create');
/** Spine's own limit for one archive step (`StepCeiling`). */
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;
const GIB = 1024 ** 3;

/**
 * Whether Data has room for a folder's copy: Spine exports the volume into staging as gzip, archives it and encrypts
 * the archive, so at the peak Data holds about three copies of its size on disk (gzip packs a little worse than the
 * pool's zstd: a tenth more, as Spine's own check counts it); and a margin so the box keeps working. Null when it has
 * room, else why not.
 */
export async function sharedFolderSpaceShortfall(folder: Pick<SharedFolderVolume, 'group' | 'sizeBytes'>,
  free: () => Promise<number> = dataFreeBytes): Promise<string | null> {
  if (folder.sizeBytes === null) return null;
  const needed = 3 * (folder.sizeBytes + Math.floor(folder.sizeBytes / 10)) + GIB;
  const available = await free();
  if (available >= needed) return null;
  // Need rounded up and free down, so a refusal never reads as needing what is free.
  const gib = (bytes: number, round: (x: number) => number) => `${(round(bytes / GIB * 10) / 10).toFixed(1)} GB`;
  return (await import('./leftovers')).withRestoreCopiesHint(
    `not enough free space on Data to copy ${folder.group} (needs about ${gib(needed, Math.ceil)}, ${gib(available, Math.floor)} free)`);
}

/** Free space on Data outside the system reserve: the copy may not use the room kept for the running box. */
function dataFreeBytes(): Promise<number> {
  return stagingFreeBytes(BACKUP_ROOT);
}

/** The instances that mount the folder (frozen while it is snapshotted): what Incus says, and what the apps record. */
export function sharedFolderContainers(folder: Pick<SharedFolderVolume, 'group' | 'usedBy'>, installed: InstallMetadata[]): string[] {
  return [...new Set([...folder.usedBy.filter(name => !name.includes('/')), ...installed.flatMap(meta => (meta.storageVolumes ?? [])
    .filter(volume => volume.sharedGroup === folder.group && volume.containerName)
    .map(volume => volume.containerName))])].sort();
}

export interface SharedFolderBackupConfig {
  folder: SharedFolderVolume;
  installed: InstallMetadata[];
  targetPath: string;
  passphrase?: string;
  useStoredPassphrase?: boolean;
  sourceIdentity: BackupSourceIdentity;
}

/** The installed apps that mount the folder. */
export function sharedFolderApps(group: string, installed: InstallMetadata[]): string[] {
  return installed.filter(meta => (meta.storageVolumes ?? []).some(volume => volume.sharedGroup === group))
    .map(meta => meta.appId).sort();
}

/**
 * Writes the folder's copy into the set. Returns how Spine encrypted the archive.
 *
 * It holds the lifecycle of each app that mounts the folder, as an app's own archive holds its app: none of them is
 * updated, removed or restored, or has its devices changed, meanwhile. It does not hold the app inventory, so an
 * install or removal of another app is not kept waiting for the copy (up to six hours). A restore and a shared folder
 * delete are kept out by the backup operation lock the set holds for its whole run. An app installed meanwhile on the
 * folder mounts it at once but is not frozen while it is snapshotted.
 */
export async function backupSharedFolder(config: SharedFolderBackupConfig, onEvent: BackupEventCallback): Promise<BackupEncryption | undefined> {
  const apps = sharedFolderApps(config.folder.group, config.installed);
  // Drive mounts every shared folder and is frozen with the apps while it is snapshotted: its keeper must not replace
  // it meanwhile.
  const { holdDrive } = await import('@/lib/drive/keeper');
  const release = await holdDrive();
  try {
    return await runWithBackupAdmission(() => backupSharedFolderUnderApps(config, apps, onEvent), work => withAppLifecycles(apps, work));
  } finally {
    release();
  }
}

async function backupSharedFolderUnderApps(config: SharedFolderBackupConfig, apps: string[], onEvent: BackupEventCallback): Promise<BackupEncryption | undefined> {
  const { folder } = config;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const stagingDir = path.join(STAGING_BASE, `shared-${folder.group}-${timestamp}`);
  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(stagingDir, 'shared-meta.json'), JSON.stringify({
      schema: 'youeye.backup.shared-meta.v1',
      group: folder.group,
      pool: folder.pool,
      volume: folder.name,
      sizeBytes: folder.sizeBytes,
      apps,
      source: config.sourceIdentity,
      timestamp: new Date().toISOString(),
    }, null, 2));
    const started = await spineClient.startBackup({
      target_path: config.targetPath,
      passphrase: config.passphrase,
      use_stored_passphrase: config.useStoredPassphrase,
      containers: await runningContainers(sharedFolderContainers(folder, config.installed)),
      volume_mappings: [],
      incus_runtimes: [],
      incus_volumes: [{ pool: folder.pool, name: folder.name }],
      staging_dir: stagingDir,
      hostname: `shared-${folder.group}`,
      backup_type: 'shared',
      shared_group: folder.group,
    });
    const deadline = Date.now() + MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const status = await spineClient.getBackupStatus().catch(() => null);
      if (!status || status.backup_id !== started.backup_id) continue;
      onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: `shared-${folder.group}`,
        message: status.message || `Backing up the shared folder ${folder.group}`, progress: status.progress });
      if (status.status === 'completed') return status.encryption;
      if (status.status === 'failed') {
        throw new Error(await (await import('./leftovers')).withRestoreCopiesHint(status.error || `Backup of the shared folder ${folder.group} failed`));
      }
    }
    throw new Error(`Backup of the shared folder ${folder.group} did not finish within 6 hours`);
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
