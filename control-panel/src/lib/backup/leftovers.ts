/**
 * What an app restore can leave on Data.
 *
 * - The copies of an app from before a restore (`.rollback/app-<id>-<time>-<uuid>`): the restore deletes its own once the
 *   app is as it should be, and leaves it when the app did not come back, when it came back unchecked, or when the
 *   Control Panel stopped midway. A copy goes once the app is restored well or removed with its data, or when an admin
 *   removes it (Settings → Backup lists them). Installing the app deletes none: the copy may hold what it lacks.
 * - Staging folders (`.staging/create`, `.staging/restore`) of a backup or restore that was cut off: nothing needs them,
 *   and no later backup or restore looks at them. They go 16 minutes after a start and once a day.
 *
 * Nothing here follows a link, and nothing outside these three folders is touched.
 */
import { lstat, opendir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { BACKUP_ROOT } from './workspace';

export const RESTORE_COPIES_ROOT = path.join(BACKUP_ROOT, '.rollback');
export const STAGING_ROOTS = ['create', 'restore'].map(kind => path.join(BACKUP_ROOT, '.staging', kind));

/** A staging folder is left over once nothing in it changed for this long. */
export const STAGING_IDLE_MS = 15 * 60 * 1000;
const AFTER_START_MS = 16 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BUSY_RETRY_MS = 30 * 60 * 1000;
/** Spine's own limit for one archive step (`StepCeiling`). */
const SPINE_STEP_LIMIT_MS = 6 * 60 * 60 * 1000;

const COPY_NAME = /^app-([a-z0-9][a-z0-9-]{0,62})-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AppRestoreCopy {
  /** The copy's folder name. */
  id: string;
  appId: string;
  madeAt: string;
  sizeBytes: number;
}

/** Whose copy a folder is and when it was made, from its whole name; null for anything else. */
export function parseCopyName(name: string): { appId: string; madeAt: string } | null {
  const match = COPY_NAME.exec(name);
  if (!match) return null;
  const madeAt = `${match[2]}T${match[3]}:${match[4]}:${match[5]}.000Z`;
  return Number.isNaN(Date.parse(madeAt)) ? null : { appId: match[1], madeAt };
}

/** The names of the real folders in `root`; none when `root` is missing or is itself a link. */
async function foldersIn(root: string): Promise<string[]> {
  try {
    if (!(await lstat(root)).isDirectory()) return [];
    return (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The size of a folder's files. What can't be read counts as nothing. */
async function treeSize(folder: string): Promise<number> {
  let size = 0;
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const item = path.join(folder, entry.name);
    if (entry.isDirectory()) size += await treeSize(item);
    else if (entry.isFile()) size += await lstat(item).then(stat => stat.size, () => 0);
  }
  return size;
}

/** The apps' copies from before a restore, newest first. */
export async function listAppRestoreCopies(root = RESTORE_COPIES_ROOT): Promise<AppRestoreCopy[]> {
  const copies: AppRestoreCopy[] = [];
  for (const id of await foldersIn(root)) {
    const parsed = parseCopyName(id);
    if (parsed) copies.push({ id, ...parsed, sizeBytes: await treeSize(path.join(root, id)) });
  }
  return copies.sort((a, b) => b.madeAt.localeCompare(a.madeAt) || a.id.localeCompare(b.id));
}

/** Remove one copy by its folder name. False when there is no such copy. */
export async function removeAppRestoreCopy(id: string, root = RESTORE_COPIES_ROOT): Promise<boolean> {
  if (!parseCopyName(id) || !(await foldersIn(root)).includes(id)) return false;
  await rm(path.join(root, id), { recursive: true });
  return true;
}

/**
 * The app was restored well, or removed with its data: its copies from before go. `madeBefore` leaves one made since (a
 * restore that began meanwhile). Never throws: a copy that stays is logged, and Settings → Backup still lists it.
 */
export async function removeCopiesOfApp(appId: string, options: { madeBefore?: number; root?: string } = {}): Promise<string[]> {
  const root = options.root ?? RESTORE_COPIES_ROOT;
  const removed: string[] = [];
  try {
    for (const id of await foldersIn(root)) {
      const copy = parseCopyName(id);
      if (copy?.appId !== appId) continue;
      if (options.madeBefore !== undefined && Date.parse(copy.madeAt) >= options.madeBefore) continue;
      await rm(path.join(root, id), { recursive: true });
      removed.push(id);
    }
  } catch (error) {
    console.warn(`[backup] A copy of ${appId} from before a restore stays: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (removed.length) console.log(`[backup] Removed ${removed.length} older cop${removed.length === 1 ? 'y' : 'ies'} of ${appId} from before a restore`);
  return removed;
}

/**
 * For a "not enough free space" refusal: what the copies take and where they can be removed, as a sentence to append.
 * Empty when there are none (or they can't be read).
 */
export async function restoreCopiesHint(root = RESTORE_COPIES_ROOT): Promise<string> {
  const copies = await listAppRestoreCopies(root).catch(() => []);
  const bytes = copies.reduce((sum, copy) => sum + copy.sizeBytes, 0);
  if (!bytes) return '';
  const size = bytes >= 1024 ** 3 / 10 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
  return `. Copies of apps from before a restore take ${size}: they can be removed in Settings → Backup`;
}

/** A backup's or restore's reason for failing: a "not enough free space" one gets `restoreCopiesHint`. */
export async function withRestoreCopiesHint(reason: string, root = RESTORE_COPIES_ROOT): Promise<string> {
  return /not enough free space/i.test(reason) ? `${reason}${await restoreCopiesHint(root)}` : reason;
}

/**
 * Whether nothing in the folder changed since `since`. The change time counts beside the modification time: unpacking an
 * archive gives files their old modification times. A folder that reaches into another file system is never idle.
 */
async function idleSince(folder: string, since: number): Promise<boolean> {
  const top = await lstat(folder);
  const pending = [folder];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const stat = await lstat(next);
    if (stat.dev !== top.dev || Math.max(stat.mtimeMs, stat.ctimeMs) > since) return false;
    if (!stat.isDirectory()) continue;
    for await (const entry of await opendir(next)) pending.push(path.join(next, entry.name));
  }
  return true;
}

export interface StagingSweep { removed: string[]; left: string[]; busy: boolean }

export interface StagingSweepDeps {
  roots: string[];
  now: () => number;
  /** Whether a backup or restore runs now: asked before the listing and before each folder goes. */
  busy: () => boolean | Promise<boolean>;
}

/** Delete the staging folders a cut-off backup or restore left. Never throws. */
export async function sweepStaging(deps: StagingSweepDeps): Promise<StagingSweep> {
  const result: StagingSweep = { removed: [], left: [], busy: false };
  for (const root of deps.roots) {
    try {
      // `.staging` itself may not be a link either.
      if (!(await lstat(path.dirname(root)).catch(() => null))?.isDirectory()) continue;
      for (const name of await foldersIn(root)) {
        const folder = path.join(root, name);
        try {
          if (!await idleSince(folder, deps.now() - STAGING_IDLE_MS)) continue;
          if (await deps.busy()) return { ...result, busy: true };
          await rm(folder, { recursive: true, force: true });
          result.removed.push(name);
        } catch (error) {
          result.left.push(`${name} (${error instanceof Error ? error.message : String(error)})`);
        }
      }
    } catch (error) {
      result.left.push(`${root} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return result;
}

/**
 * Whether Spine's backup status is of one under way. A Spine that stopped midway leaves its last step in the status for
 * ever, so one it has not written for longer than its own limit for a step is over.
 */
export function spineBackupActive(status: { status?: string; updated_at?: string } | null, now: number): boolean {
  if (!status?.status || ['idle', 'completed', 'failed'].includes(status.status)) return false;
  const updated = Date.parse(status.updated_at ?? '');
  return !Number.isFinite(updated) || now - updated < SPINE_STEP_LIMIT_MS;
}

/** A backup or restore of this process, or a backup Spine still makes for a Control Panel that restarted meanwhile. */
async function backupRunning(): Promise<boolean> {
  const { isBackupOrRestoreRunning } = await import('./platform-backup');
  if (isBackupOrRestoreRunning()) return true;
  const { spineClient } = await import('@/lib/spine/client');
  const status = await spineClient.getBackupStatus();
  // Spine was asked meanwhile: a restore may have begun.
  return spineBackupActive(status, Date.now()) || isBackupOrRestoreRunning();
}

const sweepKey = Symbol.for('youeye.backup-staging-sweep');
const sweepGlobal = globalThis as typeof globalThis & { [sweepKey]?: boolean };

async function runSweep(): Promise<void> {
  const result = await sweepStaging({ roots: STAGING_ROOTS, now: Date.now, busy: backupRunning });
  if (result.removed.length) console.log(`[backup] Removed what a cut-off backup or restore left: ${result.removed.join(', ')}`);
  if (result.left.length) console.warn(`[backup] Left for the next time: ${result.left.join('; ')}`);
  if (result.busy) setTimeout(() => void runSweep(), BUSY_RETRY_MS).unref?.();
}

/** At Control Panel start: 16 minutes from now (what a restart cut off has then been idle long enough) and daily. */
export function startStagingSweep(): void {
  if (sweepGlobal[sweepKey]) return;
  sweepGlobal[sweepKey] = true;
  setTimeout(() => void runSweep(), AFTER_START_MS).unref?.();
  setInterval(() => void runSweep(), DAY_MS).unref?.();
}
