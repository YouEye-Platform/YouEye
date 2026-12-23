/**
 * A backup drive's list of recovery points, as Settings → Backup and a new box's setup restore show it.
 *
 * Spine says when a drive's list was lost, damaged or lacks some of the repository's points (`catalog: 'unreadable'`): its points are still in the drive's
 * repository, and are read back from it with the recovery key (`readRecoveryPointsBack`). Until then the screens say
 * so and ask for the key, instead of showing the drive as empty. A point read back carries `rebuilt_at`, shown as
 * "found on the drive".
 */
import { spineClient, SpineAPIError } from '@/lib/spine/client';
import { isAppUpdateExecutorLockBusy } from '@/lib/market/update-executor-lock';
import { withRestoreLock } from './platform-backup';
import type { BackupMedia, ExternalRecoveryPoint } from './types';

/** Why the points could not be read back: another key, a backup or restore running, or the drive itself. */
export type ReadBackError = 'wrong-key' | 'busy' | 'failed';

export class RecoveryPointsReadBackError extends Error {
  constructor(public readonly code: ReadBackError, message: string) {
    super(message);
    this.name = 'RecoveryPointsReadBackError';
  }
}

export interface DriveRecoveryList {
  media: BackupMedia;
  points: ExternalRecoveryPoint[];
  /** False when the drive's list was lost or damaged (read back with the recovery key). */
  readable: boolean;
}

/** The lists of every usable drive. A drive Spine can't answer for shows no points and counts as readable. */
export async function readDriveRecoveryLists(media: BackupMedia[]): Promise<DriveRecoveryList[]> {
  return Promise.all(media
    .filter(item => item.state === 'available' || item.state === 'ready')
    .map(async item => {
      const catalog = await spineClient.getExternalRecoveryPoints(item.id)
        .catch(() => ({ recovery_points: [] as ExternalRecoveryPoint[], catalog: 'ok' as const }));
      return { media: item, points: catalog.recovery_points, readable: catalog.catalog !== 'unreadable' };
    }));
}

/** The drives whose list can't be read, for the screens' "type the recovery key" prompt. */
export function unreadableDrives(lists: DriveRecoveryList[]): Array<{ mediaId: string; driveName: string }> {
  return lists.filter(list => !list.readable)
    .map(list => ({ mediaId: list.media.id, driveName: list.media.model || 'Backup drive' }));
}

/**
 * Reads a drive's points back from its repository and writes its list again, under the backup operation lock (no
 * backup or restore runs meanwhile).
 */
export async function readRecoveryPointsBack(mediaId: string,
  key: { passphrase: string } | { useStoredPassphrase: true }): Promise<ExternalRecoveryPoint[]> {
  try {
    return await withRestoreLock(async () => (await spineClient.rebuildRecoveryCatalog({
      media_id: mediaId,
      ...('passphrase' in key ? { passphrase: key.passphrase } : { use_stored_passphrase: true }),
    })).recovery_points);
  } catch (error) {
    if (isAppUpdateExecutorLockBusy(error)) {
      throw new RecoveryPointsReadBackError('busy', 'A backup or restore is running. Try again when it has finished.');
    }
    if (error instanceof SpineAPIError && error.statusCode === 422) {
      throw new RecoveryPointsReadBackError('wrong-key', 'The recovery key does not open the backups on this drive.');
    }
    throw new RecoveryPointsReadBackError('failed', 'The recovery points could not be read from the drive.');
  }
}
