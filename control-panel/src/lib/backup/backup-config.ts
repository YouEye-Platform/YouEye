import { readFile, rename, writeFile } from 'node:fs/promises';
import { spineClient } from '@/lib/spine/client';
import type { BackupScheduleConfig } from './types';

// Spine's backup config is replaced whole on each write. The Control Panel's writers (Settings, the scheduler, the
// shared-folder rule) take turns here so none of them writes back a copy read before another one's change.
const writesKey = Symbol.for('youeye.backup-config-writes');
const writesGlobal = globalThis as typeof globalThis & { [writesKey]?: Promise<void> };

/**
 * Reads the config, applies `change` and writes the result; `change` returns null to write nothing. Returns what was
 * written (or null).
 */
export async function updateBackupConfig(
  change: (current: BackupScheduleConfig) => BackupScheduleConfig | null | Promise<BackupScheduleConfig | null>,
): Promise<BackupScheduleConfig | null> {
  const previous = writesGlobal[writesKey] ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  writesGlobal[writesKey] = previous.then(() => turn);
  await previous;
  try {
    const next = await change(await spineClient.getBackupConfig());
    if (next) await spineClient.setBackupConfig(next);
    if (typeof next?.homeFolders === 'boolean') await writeHomeFolderChoice(next.homeFolders);
    return next;
  } finally {
    release();
  }
}

// The "Home folders" choice is kept here too, in the Control Panel's own config folder: a Spine from before Homes
// were backed up (a box fallen back to its previous slot) drops `homeFolders` when it writes its config, and without
// this copy the Homes would silently stop being backed up once the box updates again. Only a written choice is kept.
let homeFolderChoiceFile = '/var/lib/youeye/config/backup-home-folders.json';

/** For tests: where the copy is kept. */
export function setHomeFolderChoiceFile(file: string): void {
  homeFolderChoiceFile = file;
}

/** The kept copy of the owner's "Home folders" choice; null when none was written (or it can't be read). */
export async function homeFolderChoiceCopy(): Promise<boolean | null> {
  try {
    const value = JSON.parse(await readFile(homeFolderChoiceFile, 'utf8')) as { homeFolders?: unknown };
    return typeof value?.homeFolders === 'boolean' ? value.homeFolders : null;
  } catch { return null; }
}

async function writeHomeFolderChoice(homeFolders: boolean): Promise<void> {
  if (await homeFolderChoiceCopy() === homeFolders) return;
  const temporary = `${homeFolderChoiceFile}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ homeFolders })}\n`, { mode: 0o600 });
    await rename(temporary, homeFolderChoiceFile);
  } catch (error) {
    console.warn(`[backup] The Home folders choice could not be kept (${error instanceof Error ? error.message : String(error)})`);
  }
}

/**
 * The "Home folders" choice in force. Spine's config without it (written by an older Spine) gets the kept copy back;
 * a choice Spine has is kept as the copy. Absent in both: off.
 */
export async function restoreHomeFolderChoice(): Promise<boolean> {
  let inForce = false;
  await updateBackupConfig(async current => {
    if (typeof current.homeFolders === 'boolean') {
      inForce = current.homeFolders;
      await writeHomeFolderChoice(current.homeFolders);
      return null;
    }
    const copy = await homeFolderChoiceCopy();
    if (copy === null) return null;
    inForce = copy;
    console.info(`[backup] The Home folders choice (${copy ? 'on' : 'off'}) was put back in the backup settings`);
    return { ...current, homeFolders: copy };
  });
  return inForce;
}
