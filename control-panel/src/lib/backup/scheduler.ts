import { createPlatformBackup } from './platform-backup';
import { spineClient } from '@/lib/spine/client';
import { restoreHomeFolderChoice, updateBackupConfig } from './backup-config';
import { applySharedFolderRule } from './shared-folder-choice';
import type { BackupScheduleConfig } from './types';
import { sendNotificationToUI } from '@/lib/health/notification-bridge';

const CHECK_INTERVAL_MS = 60_000;
/**
 * An app a scheduled set left out stays due, and is tried again no sooner than this, and only once its update no
 * longer holds it: one that waits for recovery would be left out of every set (each a whole core archive) again.
 */
export const LEFT_OUT_RETRY_MS = 60 * 60 * 1000;
/**
 * The apps the last scheduled sets left out (an unfinished app update), with why and when: kept in memory, as Spine's
 * schedule record has no field for it. After a restart of the Control Panel such an app is simply tried again.
 */
const leftOut = new Map<string, { reason: string; at: number }>();
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let lastFailureAt = 0;
let attachedMedia = new Set<string>();
let lastRuleWarning = '';

// The check runs every minute until it can read the drives: say why once, not each minute.
function warnRule(error: unknown): void {
  const message = `[backup] Could not check the backup drives for shared folders: ${error instanceof Error ? error.message : error}`;
  if (message !== lastRuleWarning) console.warn(message);
  lastRuleWarning = message;
}

export async function checkBackupMediaOffers(): Promise<void> {
  const inventory = await spineClient.getBackupMedia().catch(() => ({ media: [] }));
  const current = new Set(inventory.media.filter(media => media.state !== 'unsupported').map(media => media.id));
  for (const media of inventory.media) {
    if (media.state === 'unsupported' || attachedMedia.has(media.id)) continue;
    await sendNotificationToUI({
      title: media.state === 'blank' ? 'Backup drive detected' : 'Backup drive ready',
      message: media.state === 'blank' ? 'Prepare this drive in Settings to create encrypted YouEye backups.' : 'Create a recovery point now or use this drive for automatic backups.',
      type: 'info',
      source: 'system',
      userId: null,
      actionUrl: '/settings/backup',
    }).catch(() => undefined);
  }
  // Removing an ID means a later insertion is a new event and is offered again.
  attachedMedia = current;
  // A drive seen for the first time since the Control Panel started may hold points that decide the shared-folders
  // choice (shared-folder-choice.ts).
  await applySharedFolderRule({ media: inventory.media }).then(() => { lastRuleWarning = ''; }, warnRule);
  // A config an older Spine wrote lost the Home folders choice: the Control Panel's copy puts it back.
  await restoreHomeFolderChoice().catch(warnRule);
}

function entryDue(entry: { frequency: string; last_run?: string }, now: Date, time: string): boolean {
  if (entry.frequency !== 'daily' && entry.frequency !== 'weekly') return false;
  const [hour, minute] = time.split(':').map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return false;
  const boundary = new Date(now);
  boundary.setHours(hour, minute, 0, 0);
  if (now < boundary) return false;
  const lastRun = Date.parse(entry.last_run || '');
  const interval = entry.frequency === 'weekly' ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  return !Number.isFinite(lastRun) || lastRun < boundary.getTime() - (entry.frequency === 'weekly' ? interval - 24 * 60 * 60 * 1000 : 0);
}

function dueApps(config: BackupScheduleConfig, now: Date, updateHolds: (appId: string) => boolean): string[] {
  const time = config.schedule.core.time || '03:00';
  return (config.selectedApps ?? []).filter(appId => entryDue(config.schedule.overrides[appId] || config.schedule.defaultApp, now, time)
    && !(leftOut.has(appId) && (now.getTime() - leftOut.get(appId)!.at < LEFT_OUT_RETRY_MS || updateHolds(appId))));
}

/** Whether an app's update holds it now (running, or unfinished and waiting for recovery); unknown counts as no. */
async function appUpdateHolds(): Promise<(appId: string) => boolean> {
  if (!leftOut.size) return () => false;
  const { isAppUpdateReserved } = await import('@/lib/market/update-admission');
  return (appId) => { try { return isAppUpdateReserved(appId); } catch { return false; } };
}

/** What the owner reads in Settings → Backup about the apps still left out; undefined when none is. */
function leftOutError(): string | undefined {
  if (!leftOut.size) return undefined;
  return [...leftOut].map(([appId, { reason }]) => `${appId} was not backed up: ${reason}. It is tried again once `
    + 'that update has ended.').join(' ');
}

/** Plain words for a set's reason to leave an app out (`platform-backup.ts`). */
function leftOutReason(reason: string): string {
  if (reason.startsWith('unfinished app update')) return 'its update had not finished';
  if (reason.includes('still running')) return 'its update was still running';
  return reason;
}

/** Records a run's result on the config as it is now, so a choice saved during the run (Settings) is kept. */
async function saveResult(config: BackupScheduleConfig, completedAt?: string, completedApps: string[] = [], error?: string) {
  await updateBackupConfig(latest => {
    const current = latest?.schedule ? latest : config;
    const core = { ...current.schedule.core };
    if (completedAt) core.last_run = completedAt;
    const overrides = { ...current.schedule.overrides };
    if (completedAt) {
      for (const appId of completedApps) overrides[appId] = { ...overrides[appId], last_run: completedAt };
    }
    return { ...current, lastError: error?.slice(0, 500) || undefined, schedule: { ...current.schedule, core, overrides } };
  });
}

export async function checkScheduledBackup(now = new Date()): Promise<void> {
  if (running || Date.now() - lastFailureAt < 30 * 60 * 1000) return;
  const config = await spineClient.getBackupConfig().catch(() => null);
	if (!config || !config.enabled || !config.mediaId || !config.recoveryKeyStored) return;
	const selectedAppIds = dueApps(config, now, await appUpdateHolds().catch(() => () => false));
	const coreDue = entryDue(config.schedule.core, now, config.schedule.core.time || '03:00');
	if (!coreDue && selectedAppIds.length === 0) return;

  running = true;
  try {
    const inventory = await spineClient.getBackupMedia();
    const media = inventory.media.find(item => item.id === config.mediaId && (item.state === 'available' || item.state === 'ready'));
    if (!media) {
      // Missing removable media is expected. Keep the point due so inserting
      // the configured drive starts it on the next check without user action.
	  await saveResult(config, undefined, [], 'Waiting for the configured backup drive.');
      return;
    }
    // The rule may turn the shared-folders choice on before the point is made (shared-folder-choice.ts).
    await applySharedFolderRule({ media: [media], force: true }).catch(warnRule);
    const set = await createPlatformBackup({
      useStoredPassphrase: true,
	  selectedAppIds,
      mediaId: config.mediaId,
      reason: 'scheduled',
    }, () => undefined);
	// Only the apps the set holds are backed up. One it left out (its update unfinished, or still running after the
	// set's hour of waiting) keeps its last run, so it stays due, and is named in the error until a set holds it.
	const held = selectedAppIds.filter(appId => (set.apps ?? []).includes(appId));
	for (const appId of held) leftOut.delete(appId);
	for (const { appId, reason } of set.skippedApps ?? []) {
	  if (selectedAppIds.includes(appId)) leftOut.set(appId, { reason: leftOutReason(reason), at: now.getTime() });
	}
	// An app the owner no longer backs up is no longer waited for.
	for (const appId of leftOut.keys()) if (!(config.selectedApps ?? []).includes(appId)) leftOut.delete(appId);
	// Old backups that stay on the drive are said too, although this one is done.
	await saveResult(config, now.toISOString(), held, [leftOutError(), set.retentionError].filter(Boolean).join(' '));
    lastFailureAt = 0;
  } catch (error) {
    lastFailureAt = Date.now();
	await saveResult(config, undefined, [], error instanceof Error ? error.message : 'Automatic backup failed').catch(() => undefined);
  } finally {
    running = false;
  }
}

/** Tests only: forget the apps left out by earlier runs. */
export function resetLeftOutApps(): void {
  leftOut.clear();
}

export function startBackupScheduler(): void {
  if (timer) return;
  setTimeout(() => { void checkBackupMediaOffers(); void checkScheduledBackup(); }, 30_000);
  timer = setInterval(() => { void checkBackupMediaOffers(); void checkScheduledBackup(); }, CHECK_INTERVAL_MS);
}
