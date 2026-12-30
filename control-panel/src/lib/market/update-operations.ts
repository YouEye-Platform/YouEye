import { transient } from './startup-failure';
import { logOperationFailure } from './install-tracker';
import { PointerReleaseMetadataProvider } from '../pointer/release-metadata';
import { appUpdateJournalStore, lifecycleRefusalProblem, withAppLifecycle } from './update-admission';
import { AppUpdateTransaction, updateChangedNothing } from './update-transaction';
import type { AppUpdateRecord } from './update-journal';
import { IncusAppUpdateProvider } from './update-provider';
import { ReleaseMetadataUpdateProvider } from './update-release-metadata';
import { observeIssue, resolveIssue } from '@/lib/health/issues';
import { incusNotAnswering } from '../incus/unanswered';

/** Authenticated routes expose this bounded payload-free status, never checkpoint handles. */
export function getAppUpdateOperation(appId: string) {
  const record = appUpdateJournalStore().look(appId).filter(r => r.appId === appId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
  if (!record) return null;
  return {
    id: record.id, appId: record.appId, phase: record.phase, updatedAt: record.updatedAt,
    committed: !!record.commit, rolledBack: !!record.rollbackVerifiedAt,
    cleanupComplete: record.cleanupComplete, recoveryRequired: record.phase === 'recovery_required',
    recoveryFailed: !record.cleanupComplete && !!record.recoveryFailures?.length,
    removalPending: !record.cleanupComplete && !!record.removalRequestedAt,
    // The background tries go on: the app comes back without its owner.
    recovering: !record.cleanupComplete && retries.has(record.id),
    pending: !record.cleanupComplete, errorCode: record.errorCode,
    reopened: record.steps.some(s => s.id === 'reopen-compatible-app' && s.state === 'completed'),
  };
}

export function recoveryMessage(record: AppUpdateRecord): string {
  const app = record.appId;
  if (record.removalRequestedAt && record.steps.some(s => ['keep-postgres', 'delete-postgres', 'detach-move-staging'].includes(s.id))) {
    return `Removal of ${app} did not finish. YouEye is keeping its recovery files. Check PostgreSQL and the app containers, then retry with youeye app remove ${app} --keep-data. Data already deleted needs an earlier backup.`;
  }
  if (record.removalRequestedAt) return `Removal of ${app} did not finish. Run youeye app remove ${app} --keep-data to finish and keep what remains. Data already deleted can only be recovered from an earlier backup.`;
  const cause = record.recoveryFailures?.at(-1)?.cause;
  const retry = `Press Retry recovery in Settings → Apps, or run youeye app recover ${app}.`;
  if (!cause) return `An interrupted update of ${app} could not be verified. ${retry}`;
  const why = {
    start: `${app} could not be started from its state before the update either.`,
    restore: `The saved state of ${app} could not be restored.`,
    cleanup: `The update of ${app} could not finish reopening the app or cleaning up its recovery points.`,
    fence: `YouEye could not confirm that ${app} stopped safely during recovery.`,
  }[cause];
  return `${why} ${retry} If that fails again, you can remove it and keep its data (youeye app remove ${app} --keep-data), then open Market, install the same version and choose to use its kept data.`;
}

export async function reportRecoveryFailure(record: AppUpdateRecord) {
  await observeIssue({
    id: `app.${record.appId}.update-recovery`, severity: 'critical', source: 'market-updater',
    title: `${record.appId} update recovery requires attention`, body: recoveryMessage(record),
    fixable: false, debounce: 1,
  });
}

/**
 * Whether a recovery failed only because the box was too busy for it, although it was up: Incus not answering, a
 * container or another operation not done in its time. The same recovery can succeed a little later, so it is tried
 * again without an alarm.
 */
function notReadyYet(error: unknown): boolean {
  if (incusNotAnswering(error)) return true;
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth++) {
    if (current.name === 'IncusOperationError' && (current as { outcome?: unknown }).outcome === 'timeout') return true;
  }
  return false;
}

/** `quietWhen`: a recovery that failed for such a cause raises no issue; the caller tries it again. */
export async function recoverAppUpdateOperation(appId: string, operationId: string,
  options: { quietWhen?: (error: unknown) => boolean } = {}): Promise<void> {
  const store = appUpdateJournalStore();
  const record = store.read(operationId);
  if (record.appId !== appId) throw new Error('Update operation does not belong to this app');
  if (record.cleanupComplete) {
    // Cleanup may have finished in another executor before this process could
    // acknowledge its health issue. Never clear a newer unfinished operation.
    const records = store.list(appId).filter(r => r.appId === appId);
    const latest = records.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
    if (latest?.id !== operationId || records.some(r => !r.cleanupComplete)
      || (!record.commit && !record.rollbackVerifiedAt && !record.endedByRemovalAt)) {
      throw new Error('Application recovery is not verified complete');
    }
    await resolveIssue(`app.${appId}.update-recovery`);
    return;
  }
  await withAppLifecycle(appId, async () => {
    await store.withExecutor(operationId, async lease => {
      if (lease.snapshot().endedByRemovalAt) return lease.finishCleanup();
      if (lease.snapshot().verifiedRemoval) {
        const { finishVerifiedRemoval } = await import('./update-removal');
        return finishVerifiedRemoval(lease);
      }
      const provider = record.operationKind === 'release-metadata'
        ? new ReleaseMetadataUpdateProvider(store.directory) : record.operationKind === 'pointer-release-metadata'
          ? new PointerReleaseMetadataProvider(store.directory) : new IncusAppUpdateProvider();
      try {
        await new AppUpdateTransaction(lease, provider).recover();
      } catch (error) {
        const failed = lease.snapshot();
        if (!options.quietWhen?.(error)) {
          await reportRecoveryFailure(failed).catch(e => logOperationFailure('Recording failed recovery', e));
        }
        throw new AppRecoveryError(recoveryMessage(failed), { cause: error });
      }
    });
    await resolveIssue(`app.${appId}.update-recovery`);
  }, { store, recoveryOperationId: operationId });
}

export class AppRecoveryError extends Error {
  readonly name = 'AppRecoveryError';
}

/** After the try at the start: a box with many apps is ready some minutes after a power loss. */
export const RECOVERY_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 480_000];
/** Another operation holds the app (or a System update the platform): asked again this often, for up to an hour. */
const HELD_RETRY_MS = 30_000;
const HELD_RETRIES = 120;

export interface RecoveryRetryDependencies {
  sleep(ms: number): Promise<void>;
  incusReady(): Promise<void>;
  /** One quick look at the box, before each try (`box-ready.ts`). */
  boxReady(): Promise<boolean>;
}
const retryDependencies: RecoveryRetryDependencies = {
  sleep: ms => new Promise(resolve => { setTimeout(resolve, ms).unref(); }),
  incusReady: async () => {
    const { waitForIncusReady, waitForAutostartSettled } = await import('../incus/readiness');
    await waitForIncusReady();
    // Incus answers long before it has started the box's containers. The try itself judges what is still missing.
    await waitForAutostartSettled().catch(error => logOperationFailure('Waiting for the containers of the start', error));
  },
  boxReady: async () => (await import('./box-ready')).boxReady(),
};

/**
 * Asked before a try, as a part may come up while the try fails: what failed on a box that was not ready says nothing
 * about the app, whatever its words are. On a box that was ready the error itself decides. An update that changed
 * nothing only has to start the app again, so its recovery is tried again whatever failed.
 */
async function tryAgainAfter(record: AppUpdateRecord, deps: RecoveryRetryDependencies): Promise<(error: unknown) => boolean> {
  if (updateChangedNothing(record)) return () => true;
  const ready = await deps.boxReady().catch(() => false);
  return ready ? notReadyYet : () => true;
}

// Operations whose recovery is tried again in the background. Next may bundle this module more than once.
const retryKey = Symbol.for('youeye.app-update-recovery-retries');
const retryGlobal = globalThis as typeof globalThis & { [retryKey]?: Map<string, Promise<void>> };
const retries = retryGlobal[retryKey] ??= new Map<string, Promise<void>>();

/** For tests: the background recoveries now under way. */
export function pendingRecoveryRetries(): Promise<void>[] { return [...retries.values()]; }

/**
 * An update ended before it changed anything (its app did not stop in time, say) and the app did not start again in the
 * update's own recovery: it goes on in the background, with no alarm until the last try. False: not such an update.
 */
export function resumeUnchangedApp(record: AppUpdateRecord, given: Partial<RecoveryRetryDependencies> = {}): boolean {
  if (record.cleanupComplete || !updateChangedNothing(record)) return false;
  retryRecoveryLater(record.appId, record.id, { ...retryDependencies, ...given });
  return true;
}

/**
 * The box was not ready for the recovery at the start, or an update that changed nothing could not start its app
 * again. The app stays blocked by its receipt, everything else goes on, and the same recovery runs again once the box
 * is up. Only the last failure, or one with another cause, raises the issue.
 * The app's own locks decide who recovers: an owner's recovery or removal in the meantime wins.
 */
function retryRecoveryLater(appId: string, id: string, deps: RecoveryRetryDependencies): void {
  if (retries.has(id)) return;
  retries.set(id, (async () => {
    try { await retryRecovery(appId, id, deps); }
    catch (error) { logOperationFailure(`Recovery of the ${appId} update ${id} in the background`, error); }
    finally { retries.delete(id); }
  })());
}

async function retryRecovery(appId: string, id: string, deps: RecoveryRetryDependencies): Promise<void> {
  const store = appUpdateJournalStore();
  // A removal that was already under way is finished here like any recovery; one asked for meanwhile is the owner's.
  const removing = !!store.read(id).removalRequestedAt;
  const settled = () => {
    const record = store.read(id);
    return record.cleanupComplete || (!!record.removalRequestedAt && !removing);
  };
  let held = 0;
  for (let attempt = 0; attempt < RECOVERY_RETRY_DELAYS_MS.length;) {
    const delay = held ? HELD_RETRY_MS : RECOVERY_RETRY_DELAYS_MS[attempt];
    console.warn(`[app-updates] ${held ? `${appId} is in use` : `The recovery of the ${appId} update did not finish`}; trying again in ${delay / 1000} seconds.`);
    await deps.sleep(delay);
    if (settled()) return;
    let again = notReadyYet;
    try {
      await deps.incusReady();
      again = await tryAgainAfter(store.read(id), deps);
      if (settled()) return;
      await recoverAppUpdateOperation(appId, id, { quietWhen: again });
      console.log(`[app-updates] the interrupted ${appId} update is recovered.`);
      return;
    } catch (error) {
      logOperationFailure(`Recovery of the ${appId} update ${id} in the background`, error);
      if (lifecycleRefusalProblem(error) === null) {
        if (++held > HELD_RETRIES) break;
        continue;
      }
      held = 0;
      if (!again(error)) {
        // An AppRecoveryError raised its issue already.
        if (!(error instanceof AppRecoveryError) && !settled()) await reportRecoveryFailure(store.read(id));
        return;
      }
      attempt++;
    }
  }
  if (!settled()) await reportRecoveryFailure(store.read(id));
}

/** Await before watchdogs/queues start; unfinished receipts remain exclusion evidence. */
export async function reconcileAppUpdateOperations(given: Partial<RecoveryRetryDependencies> = {}): Promise<void> {
  const deps = { ...retryDependencies, ...given };
  const { records: scanned, damaged } = appUpdateJournalStore().scan();
  for (const { file, appId } of damaged) {
    console.error(`[app-updates] update receipt ${file} can't be read; ${appId ? `${appId} stays blocked` : 'every app stays blocked'}`);
    await observeIssue({
      id: appId ? `app.${appId}.update-recovery` : 'market.update-journal.damaged', severity: 'critical', source: 'market-updater',
      title: appId ? `${appId} update record is damaged` : 'An app update record is damaged',
      body: `/var/lib/youeye/state/app-updates/operations/${file} can't be read (corrupt, or wrong owner or mode). ${appId
        ? `Updates, installs and removal of ${appId} are refused until it is fixed (then \`youeye app recover ${appId}\` or a Control Panel restart closes this); other apps are not affected.`
        : 'It names no app, so every app update and install is refused until it is fixed and the Control Panel restarted.'} Its recovery points are kept.`,
      fixable: false, debounce: 1,
    });
  }
  // A receipt with no app in its name could be any app's: nothing can be recovered safely (as before 0.6.9).
  if (damaged.some(d => !d.appId)) throw new Error('An app update receipt that names no app is damaged');
  // Closing an earlier alarm is not part of reading the journal. The health registry lives in PostgreSQL, which a
  // fresh box gets only during its first deploy (the Control Panel starts before it): this start then goes on, and an
  // alarm that stays open keeps refusing app updates, which is the safe side. A damaged receipt above is still
  // recorded or fails the start.
  try {
    await resolveIssue('market.update-journal.damaged');
  } catch (error) {
    console.warn(`[app-updates] the health registry can't be read yet; the damaged-receipt alarm is closed at a later start: ${
      error instanceof Error ? error.message : String(error)}`);
  }
  const blocked = new Set(damaged.map(d => d.appId));
  const records = scanned.filter(r => !blocked.has(r.appId));
  for (const record of records.filter(r => !r.cleanupComplete)) {
    if (retries.has(record.id)) continue;
    const again = await tryAgainAfter(record, deps);
    try {
      await recoverAppUpdateOperation(record.appId, record.id, { quietWhen: again });
    } catch (error) {
      logOperationFailure(`Recovery of the ${record.appId} update ${record.id} at start`, error);
      if (again(error)) {
        retryRecoveryLater(record.appId, record.id, deps);
        continue;
      }
      if (transient(error)) throw error;
      if (!(error instanceof AppRecoveryError)) await reportRecoveryFailure(appUpdateJournalStore().read(record.id));
    }
  }
  // Operations finished by builds before 0.6.9 left their recovery labels on restored app containers, which blocks
  // every System update's checkpoint. Clear them for finished operations (the provider does it at cleanup now).
  const labelsCleared = new Set<string>();
  for (const record of records.filter(r => r.cleanupComplete)) {
    try {
      const { clearRecoveryLabels } = await import('./update-provider');
      await clearRecoveryLabels(record.id, Object.keys(record.originalRunning));
      labelsCleared.add(record.id);
    } catch (error) {
      logOperationFailure(`Clearing recovery labels of the ${record.appId} update ${record.id}`, error);
    }
  }
  const latest = new Map<string, AppUpdateRecord>();
  for (const record of records.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    latest.set(record.appId, record);
  }
  pruneFinishedOperations(records, latest, labelsCleared);
  for (const record of latest.values()) {
    if (record.cleanupComplete && (record.commit || record.rollbackVerifiedAt || record.endedByRemovalAt)) {
      await recoverAppUpdateOperation(record.appId, record.id);
    }
  }
}

const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Finished receipts older than 30 days go, except each app's latest (its update status) and any whose recovery labels
 * could not be cleared (Spine's checkpoint accepts such labels only while the receipt says the operation finished).
 */
export function pruneFinishedOperations(records: AppUpdateRecord[], latest: Map<string, AppUpdateRecord>,
  labelsCleared: Set<string>, now = Date.now()): number {
  const store = appUpdateJournalStore();
  let pruned = 0;
  for (const record of records) {
    if (!record.cleanupComplete || latest.get(record.appId)?.id === record.id || !labelsCleared.has(record.id)
      || now - Date.parse(record.updatedAt) < PRUNE_AFTER_MS) continue;
    try {
      if (store.prune(record.id)) pruned++;
    } catch (error) {
      logOperationFailure(`Pruning the finished ${record.appId} update ${record.id}`, error);
    }
  }
  if (pruned) console.log(`[app-updates] pruned ${pruned} finished update receipts older than 30 days`);
  return pruned;
}
