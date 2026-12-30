import { createPlatformBackup } from './platform-backup';
import { spineClient } from '@/lib/spine/client';
import { restoreHomeFolderChoice, updateBackupConfig } from './backup-config';
import { applySharedFolderRule } from './shared-folder-choice';
import type { BackupMedia, BackupScheduleConfig } from './types';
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
const FAILURE_RETRY_MS = 30 * 60 * 1000;
let lastFailureAt = 0;
/** Spine's answer to a set that does not fit on the drive (`driveIsFull`, spine/internal/backup/repository.go). */
const DRIVE_FULL_STATUS = 507;
/** A drive has clearly more room than when the set did not fit once this much more of it is free. */
const MORE_ROOM_BYTES = 1024 ** 3;
/** A saved time this far ahead of the clock was written while the clock was wrong. */
const CLOCK_SLACK_MS = 24 * 60 * 60 * 1000;
/**
 * The last scheduled set did not fit on the drive. Another try writes the whole set to the box again and pauses its
 * apps, in vain: it waits for the next scheduled time, unless something that decides whether it fits has changed.
 * Kept in memory: after a restart of the Control Panel there is one more try.
 */
let driveFull: { until: number; choice: string; freeBytes?: number } | null = null;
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

/** Whether less than `span` has passed since `since`; a time ahead of the clock (it was wrong then) counts as passed. */
function within(since: number, now: number, span: number): boolean {
  return since <= now && now - since < span;
}

/** What the owner chose that decides how large a set is, where it goes and when. */
function fittingChoice(config: BackupScheduleConfig): string {
  return JSON.stringify([config.mediaId, config.schedule.core.time, [...config.selectedApps ?? []].sort(), config.sharedFolders === true, config.homeFolders === true]);
}

/** The next time of day the schedule makes backups at, after `now`. */
function nextScheduledTime(config: BackupScheduleConfig, now: Date): number {
  const [hour, minute] = (config.schedule.core.time || '03:00').split(':').map(Number);
  const next = new Date(now);
  next.setHours(hour, minute, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

/** Whether a set that did not fit would still not fit. A drive that was taken out and put back may have been emptied. */
function stillFull(config: BackupScheduleConfig, media: BackupMedia, now: Date): boolean {
  if (!driveFull) return false;
  const left = driveFull.until - now.getTime();
  if (left <= 0 || left > 2 * CLOCK_SLACK_MS || driveFull.choice !== fittingChoice(config) || media.state !== 'ready') return false;
  return driveFull.freeBytes === undefined || media.free_bytes === undefined
    || media.free_bytes < driveFull.freeBytes + MORE_ROOM_BYTES;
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
  // A last run well ahead of now was saved while the clock was wrong: it says nothing.
  return !Number.isFinite(lastRun) || lastRun > now.getTime() + CLOCK_SLACK_MS || lastRun < boundary.getTime() - (entry.frequency === 'weekly' ? interval - 24 * 60 * 60 * 1000 : 0);
}

/** An app's own schedule; one saved without a frequency follows the apps' default (Spine answers without it), or the server's. */
function appEntry(config: BackupScheduleConfig, appId: string): { frequency: string; last_run?: string } {
  const own = config.schedule.overrides?.[appId];
  return own?.frequency ? own : { frequency: (config.schedule.defaultApp ?? config.schedule.core).frequency, last_run: own?.last_run };
}

function dueApps(config: BackupScheduleConfig, now: Date, updateHolds: (appId: string) => boolean): string[] {
  const time = config.schedule.core.time || '03:00';
  return (config.selectedApps ?? []).filter(appId => entryDue(appEntry(config, appId), now, time)
    && !(leftOut.has(appId) && (within(leftOut.get(appId)!.at, now.getTime(), LEFT_OUT_RETRY_MS) || updateHolds(appId))));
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
  if (running || within(lastFailureAt, Date.now(), FAILURE_RETRY_MS)) return;
  const config = await spineClient.getBackupConfig().catch(() => null);
  if (!config || !config.enabled || !config.mediaId || !config.recoveryKeyStored) return;
  const dueAppIds = dueApps(config, now, await appUpdateHolds().catch(() => () => false));
  const coreDue = entryDue(config.schedule.core, now, config.schedule.core.time || '03:00');
  if (!coreDue && dueAppIds.length === 0) return;

  running = true;
  let choice = fittingChoice(config);
  try {
    // An app that was removed stays chosen (installed again, it is backed up again), but no set can hold it.
    const { listInstalledApps } = await import('@/lib/market/metadata');
    const installed = new Set((await listInstalledApps()).map(app => app.appId));
    const selectedAppIds = dueAppIds.filter(appId => installed.has(appId));
    // One that is gone, or that the owner no longer backs up, is no longer waited for.
    for (const appId of leftOut.keys()) {
      if (!installed.has(appId) || !(config.selectedApps ?? []).includes(appId)) leftOut.delete(appId);
    }
    if (!coreDue && selectedAppIds.length === 0) return;
    const inventory = await spineClient.getBackupMedia();
    const media = inventory.media.find(item => item.id === config.mediaId && (item.state === 'available' || item.state === 'ready'));
    if (!media) {
      // Missing removable media is expected. Keep the point due so inserting
      // the configured drive starts it on the next check without user action.
      driveFull = null;
      await saveResult(config, undefined, [], 'Waiting for the configured backup drive.');
      return;
    }
    if (stillFull(config, media, now)) return;
    driveFull = null;
    // The rule may turn the shared-folders choice on before the point is made (shared-folder-choice.ts).
    await applySharedFolderRule({ media: [media], force: true }).catch(warnRule);
    choice = await spineClient.getBackupConfig().then(fittingChoice).catch(() => choice);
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
    // Old backups that stay on the drive are said too, although this one is done.
    await saveResult(config, now.toISOString(), held, [leftOutError(), set.retentionError].filter(Boolean).join(' '));
    lastFailureAt = 0;
  } catch (error) {
    if ((error as { statusCode?: unknown } | null)?.statusCode === DRIVE_FULL_STATUS) await noteDriveFull(config, choice, now);
    else lastFailureAt = Date.now();
    await saveResult(config, undefined, [], error instanceof Error ? error.message : 'Automatic backup failed').catch(() => undefined);
  } finally {
    running = false;
  }
}

/** Remembers a drive that was too full, with its room as the failed store left it. */
async function noteDriveFull(config: BackupScheduleConfig, choice: string, now: Date): Promise<void> {
  const inventory = await spineClient.getBackupMedia().catch(() => ({ media: [] as BackupMedia[] }));
  driveFull = {
    until: nextScheduledTime(config, now), choice,
    freeBytes: inventory.media.find(item => item.id === config.mediaId)?.free_bytes,
  };
}

/** Tests only: forget what earlier runs left in memory (apps left out, a full drive, a failure). */
export function resetLeftOutApps(): void {
  leftOut.clear();
  driveFull = null;
  lastFailureAt = 0;
}

export function startBackupScheduler(): void {
  if (timer) return;
  setTimeout(() => { void checkBackupMediaOffers(); void checkScheduledBackup(); }, 30_000);
  timer = setInterval(() => { void checkBackupMediaOffers(); void checkScheduledBackup(); }, CHECK_INTERVAL_MS);
}
