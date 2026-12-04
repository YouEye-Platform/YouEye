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
    return next;
  } finally {
    release();
  }
}
