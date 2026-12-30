/**
 * One copy of a person's Home in a backup set: `youeye/home/<person>/`, made after the shared folders when the owner
 * backs up Home folders (Settings → Backup → Home folders). Every Home on the box is copied, kept Homes of removed
 * people included. Drive, the only instance that mounts a Home, is frozen while its volume is snapshotted, as an app
 * is for its own.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spineClient } from '@/lib/spine/client';
import type { HomeVolume } from '@/lib/drive/homes';
import type { BackupEncryption, BackupEventCallback } from './types';
import type { BackupSourceIdentity } from './compatibility';
import { BACKUP_STAGING_ROOT, runningContainers } from './workspace';

const STAGING_BASE = path.join(BACKUP_STAGING_ROOT, 'create');
/** Spine's own limit for one archive step (`StepCeiling`). */
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;

/** How a Home is named to the owner: its person's username when it was made (also for a removed person). */
export function homeLabel(home: Pick<HomeVolume, 'person' | 'username'>): string {
  return `the Home of ${home.username || 'a removed person'}`;
}

export interface HomeFolderBackupConfig {
  home: HomeVolume;
  targetPath: string;
  passphrase?: string;
  useStoredPassphrase?: boolean;
  sourceIdentity: BackupSourceIdentity;
}

/**
 * Writes the Home's copy into the set, with `home-meta.json` (its person, username and owner uid: a restore checks
 * the uid is no other person's). Returns how Spine encrypted the archive. The caller holds Drive from its keeper, so
 * the Home is neither unmounted nor deleted meanwhile.
 */
export async function backupHomeFolder(config: HomeFolderBackupConfig, onEvent: BackupEventCallback): Promise<BackupEncryption | undefined> {
  const { home } = config;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const stagingDir = path.join(STAGING_BASE, `home-${home.person}-${timestamp}`);
  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(stagingDir, 'home-meta.json'), JSON.stringify({
      schema: 'youeye.backup.home-meta.v1',
      person: home.person,
      username: home.username,
      uid: home.uid,
      pool: home.pool,
      volume: home.name,
      limitBytes: home.limitBytes,
      source: config.sourceIdentity,
      timestamp: new Date().toISOString(),
    }, null, 2));
    const started = await spineClient.startBackup({
      target_path: config.targetPath,
      passphrase: config.passphrase,
      use_stored_passphrase: config.useStoredPassphrase,
      containers: await runningContainers(home.usedBy.filter(name => !name.includes('/'))),
      volume_mappings: [],
      incus_runtimes: [],
      incus_volumes: [{ pool: home.pool, name: home.name }],
      staging_dir: stagingDir,
      hostname: `home-${home.person}`,
      backup_type: 'home',
      home_person: home.person,
    });
    const deadline = Date.now() + MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const status = await spineClient.getBackupStatus().catch(() => null);
      if (!status || status.backup_id !== started.backup_id) continue;
      onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: `home-${home.person}`,
        message: status.message || `Backing up ${homeLabel(home)}`, progress: status.progress });
      if (status.status === 'completed') return status.encryption;
      if (status.status === 'failed') {
        throw new Error(await (await import('./leftovers')).withRestoreCopiesHint(status.error || `Backup of ${homeLabel(home)} failed`));
      }
    }
    throw new Error(`Backup of ${homeLabel(home)} did not finish within 6 hours`);
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
