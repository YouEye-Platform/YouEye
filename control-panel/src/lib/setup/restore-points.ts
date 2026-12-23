import type { BackupMedia, ExternalRecoveryPoint } from '@/lib/backup/types';

/** A drive's recovery point as the setup restore offers it. */
export interface SetupRecoveryPoint {
  backupId: string;
  createdAt: string;
  apps: string[];
  mediaId: string;
  driveName: string;
  /** Read back from the drive after the drive's list was lost or lacked it. */
  foundOnDrive: boolean;
}

export function setupRecoveryPoint(point: ExternalRecoveryPoint, media: BackupMedia): SetupRecoveryPoint {
  return {
    backupId: point.backup_id,
    createdAt: point.created_at,
    apps: point.apps,
    mediaId: media.id,
    driveName: media.model || 'Backup drive',
    foundOnDrive: Boolean(point.rebuilt_at),
  };
}
