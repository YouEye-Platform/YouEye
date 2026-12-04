/**
 * The update's rule for the "Shared folders" backup choice. Until shared folders had their own entry in a recovery
 * point, every app backup copied the shared folders the app mounts. So while the choice is not decided (no
 * `sharedFolders` in the backup config), a recovery point made before that change (no `sharedFolders` in its set
 * record, no `shared_folders` in its drive catalog entry) that lists an app mounting a shared folder on this box
 * already holds one: the household backs it up, and the choice is turned on. New boxes, and boxes whose points
 * hold none, start off. The owner's switch writes true or false, and the rule never changes a written value.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { listInstalledApps } from '@/lib/market/metadata';
import { spineClient } from '@/lib/spine/client';
import { updateBackupConfig } from './backup-config';
import type { BackupMedia } from './types';
import { BACKUP_ROOT } from './workspace';

interface PointSummary {
  apps?: unknown;
  /** A local set record's field (this release on). */
  sharedFolders?: unknown;
  /** A drive catalog entry's field (this release on). */
  shared_folders?: unknown;
}

/** The apps a point made before shared folders had their own entry lists that mount a shared folder here now. */
export function pointHeldSharedFolder(point: PointSummary, sharedApps: ReadonlySet<string>): boolean {
  if (Array.isArray(point.sharedFolders) || Array.isArray(point.shared_folders)) return false;
  return Array.isArray(point.apps) && point.apps.some(app => typeof app === 'string' && sharedApps.has(app));
}

// Each drive's catalog is read once per Control Panel start (and again before a scheduled backup); so are the
// local sets.
const checkedKey = Symbol.for('youeye.shared-folder-choice-checked');
const checkedGlobal = globalThis as typeof globalThis & { [checkedKey]?: Set<string> };
const checked = (checkedGlobal[checkedKey] ??= new Set<string>());
const LOCAL = '#local';

async function localPoints(): Promise<PointSummary[]> {
  const root = path.join(BACKUP_ROOT, 'sets');
  let names: string[];
  try { names = await readdir(root); } catch { return []; }
  const points: PointSummary[] = [];
  for (const name of names) {
    try {
      const record = JSON.parse(await readFile(path.join(root, name, 'backup-set.json'), 'utf8'));
      if (record?.status === 'completed') points.push(record);
    } catch { /* a set being written or damaged is no evidence */ }
  }
  return points;
}

/**
 * Applies the rule. `media` is the drive list when the caller has it; `force` reads the drives and local sets again
 * (before a scheduled backup). Returns true when it turned the choice on.
 */
export async function applySharedFolderRule(options: { media?: BackupMedia[]; force?: boolean } = {}): Promise<boolean> {
  const config = await spineClient.getBackupConfig();
  if (typeof config.sharedFolders === 'boolean') return false;
  const sharedApps = new Set((await listInstalledApps())
    .filter(meta => (meta.storageVolumes ?? []).some(volume => volume.sharedGroup))
    .map(meta => meta.appId));
  // With no app on a shared folder nothing can match; read again once one is installed.
  if (sharedApps.size === 0) return false;
  const media = options.media ?? (await spineClient.getBackupMedia()).media;
  let evidence: string | null = null;
  if (options.force || !checked.has(LOCAL)) {
    const point = (await localPoints()).find(candidate => pointHeldSharedFolder(candidate, sharedApps));
    if (point) evidence = `local recovery point ${String((point as { id?: unknown }).id ?? '')}`.trim();
    checked.add(LOCAL);
  }
  for (const drive of media) {
    if (evidence) break;
    if ((drive.state !== 'available' && drive.state !== 'ready') || (!options.force && checked.has(drive.id))) continue;
    const catalog = await spineClient.getExternalRecoveryPoints(drive.id);
    const point = catalog.recovery_points.find(candidate => pointHeldSharedFolder(candidate, sharedApps));
    if (point) evidence = `recovery point ${point.backup_id} on drive ${drive.id}`;
    checked.add(drive.id);
  }
  if (!evidence) return false;
  const written = await updateBackupConfig(current =>
    typeof current.sharedFolders === 'boolean' ? null : { ...current, sharedFolders: true });
  if (written) console.info(`[backup] Shared folders are backed up from now on: ${evidence} already holds one`);
  return written !== null;
}

/** For tests: forget which drives were read. */
export function resetSharedFolderRule(): void {
  checked.clear();
}
