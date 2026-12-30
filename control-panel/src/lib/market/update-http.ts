/**
 * Authenticated Market update endpoint. Retains the CLI's SSE response format.
 * An update is checked here, then waits its turn in the app queue (`app-queue.ts`): the stream says where it waits
 * (`queued`), then its progress once it runs; a JSON caller gets 202 with the job at once. Durable admission in
 * updateMarketApp is authoritative across processes.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken } from '@/lib/auth/session';
import { getInstalledApp } from '@/lib/market/installed-apps';
import { updateMarketApp } from '@/lib/market/updater';
import { timedOutDatabaseCommand } from '@/lib/incus/unanswered';
import { getAppUpdateOperation } from '@/lib/market/update-operations';
import { withUserOperationLockWait } from '@/lib/market/update-admission';
import {
  AppQueueStoppedError, activeAppJob, appJobsOf, enqueueAppJob, isAppQueueStopped, registerAppJobExecutor, subscribeAppJob,
  waitForAppJob,
  type AppJobContext, type AppJobOutcome, type AppJobProgress, type AppJobRecord, type AppJobView,
} from '@/lib/market/app-queue';
import type { InstallEvent } from '@/lib/market/types';
import { APP_UPDATE_STAGE_TEXT, UPDATE_COMPLETE_TEXT, type AppUpdateStage } from '@/lib/market/update-stages';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { isLifecycleBusy } from '@/lib/http/lifecycle-busy';
import { readInputValues } from '@/lib/market/app-format/inputs';
import { displayRelease } from '@/lib/version';
import { englishFolderLine, folderLines, type HouseholdFolderView } from '@/lib/market/household-lines';

const COMMITTED_PENDING = 'The new version is installed, but the app is still in maintenance: reopening it did not '
  + 'finish. Retry recovery (youeye app recover <app>); the cause is in the Control Panel log.';

const COMMITTED_CLEANUP_PENDING = 'The new version is installed and the app is open; removing the update\'s '
  + 'recovery points did not finish. Retry recovery (youeye app recover <app>); the cause is in the Control Panel log.';

const ROLLED_BACK = 'The update failed and was rolled back: the app runs its previous version. The cause is in the '
  + 'Control Panel log.';

/** Incus could not replace the old container's files: something on the box still held them (snapshot.ts `rebuildContainer`). */
const RUNTIME_BUSY = 'The update failed and was rolled back: the app runs its previous version. A part of the app was '
  + 'still in use on the box. Restart the box, then update the app again.';

/** Database moves the new engine refused (update-provider.ts `moveOwnDatabase`), before any data was emptied. */
const MOVE_REFUSALS = new Set(['database-extension-missing', 'database-engine-downgrade']);

const RECOVERY_REQUIRED = 'The update failed and the app could not be brought back: it stays in maintenance and its '
  + 'recovery points are kept. Retry recovery (youeye app recover <app>); the cause is in the Control Panel log.';

/** The update ended before it changed anything; its app is started again in the background (update-operations.ts). */
const STARTS_AGAIN = 'The app is not back yet: YouEye starts it again by itself within a few minutes.';

const SETUP_CHANGED = 'Setup steps changed: the new version of this app, added by URL, runs different setup files inside '
  + 'its containers. Nothing was changed. Update again and allow them (allowSetup; youeye app update <app> --allow-setup) '
  + 'only if you trust its publisher.';

/**
 * What a finished update says. An app that already runs what its source offers is told so, not "Update complete".
 * A move to the Market and a same-package manifest happen only to native apps: their version is shown as YouEye's ("0.7");
 * an app already up to date shows it so when the updater marks it as numbered like YouEye (`releaseNumbering`).
 */
export function completedMessage(result: { sharedFolders?: string[]; addedSharedFolders?: string[]; appName?: string; unchanged?: boolean;
  moved?: boolean; manifestUpdated?: boolean; newVersion?: string; releaseNumbering?: true; householdFolders?: HouseholdFolderView; stillStarting?: true }): string {
  if (result.moved) {
    return `Already up to date${result.newVersion ? ` (version ${displayRelease(result.newVersion)})` : ''}: it now takes its updates from its Market; nothing was downloaded or restarted.`;
  }
  if (result.manifestUpdated) {
    return `Update complete${result.newVersion ? ` (version ${displayRelease(result.newVersion)})` : ''}: the Market's new manifest for the same package; nothing was downloaded or restarted.`;
  }
  if (result.unchanged) {
    const version = result.newVersion && result.releaseNumbering ? displayRelease(result.newVersion) : result.newVersion;
    return `Already up to date${version ? ` (version ${version})` : ''}: nothing was changed.`;
  }
  // A shared folder the new version started using is mounted at once (the owner's rule: at once, and it says so).
  const added = addedSharedFoldersSentence(result.appName, result.addedSharedFolders);
  // "Jellyfin now sees Music (can't change it)": the household folders the release uses that the app did not.
  const folders = result.householdFolders
    ? folderLines(result.householdFolders, { internet: false }).map((line) => `${englishFolderLine(line, result.appName || 'The app', 'update')}.`) : [];
  const sharedFolders = result.sharedFolders;
  const parts = [
    ...(added ? [added] : []),
    ...folders,
    ...(sharedFolders?.length ? [`Shared folders (${sharedFolders.join(', ')}) are used in place and never rolled back.`] : []),
    // Last: the update waited for the app to answer and it did not in time (app-answers.ts); updated all the same.
    ...(result.stillStarting ? [`${result.appName || 'The app'} is still starting; it opens once it is ready.`] : []),
  ];
  // Said plainly: the update kept the app's data (a failed one is rolled back to its restore point).
  return [UPDATE_COMPLETE_TEXT, ...parts].join(' ');
}

/** "Audiobookshelf now uses the shared folder media." (several: "the shared folders books and media"); null for none. */
export function addedSharedFoldersSentence(appName: string | undefined, groups: string[] | undefined): string | null {
  if (!groups?.length) return null;
  const list = groups.length === 1 ? groups[0] : `${groups.slice(0, -1).join(', ')} and ${groups[groups.length - 1]}`;
  return `${appName || 'The app'} now uses the shared folder${groups.length > 1 ? 's' : ''} ${list}.`;
}

const UPDATE_FAILED = 'Update failed. Check the operation status.';

function publicUpdateFailure(code: unknown): string {
  if (code === 'unsupported-shared-resource') return 'Update blocked: app storage or its database has writers outside this app.';
  if (code === 'insufficient-recovery-capacity') return 'Update blocked: insufficient space for the new version\'s download, recovery checkpoints and cleanup.';
  if (code === 'image-download-failed') return 'Update not started: the new version could not be downloaded. Nothing was changed; the app kept running. The cause is in the Control Panel log.';
  if (code === 'proxy-address-unavailable') return 'Update not started: the address of YouEye\'s reverse proxy on the app\'s network could not be confirmed. The app was not changed.';
  if (code === 'foreign-or-missing-container') return 'Update blocked: an app container has a network interface or owner the update cannot verify (see the Control Panel log).';
  if (code === 'foreign-volume' || code === 'unknown-mutable-volume') return 'Update blocked: app storage ownership could not be verified.';
  if (code === 'unknown-security-state') return 'Update blocked: the app\'s security files could not be read safely (see the Control Panel log).';
  if (code === 'old-runtime-unavailable') return 'Update blocked: the previous runtime is unavailable for recovery.';
  if (code === 'operation_in_progress') return 'Another update or operation is in progress; try again in a moment.';
  if (code === 'committed-reopen-pending') return COMMITTED_PENDING;
  if (code === 'committed-post-update-failed') return 'The new version is installed and the app is open, but a step after the update failed; the cause is in the Control Panel log.';
  if (code === 'recovery_required') return RECOVERY_REQUIRED;
  if (code === 'writer-stop-timeout') return 'Update not started: a container of this app did not stop in time. Nothing was changed.';
  if (code === 'postgres-runtime-change-excluded') return 'Update not possible in place: the new version changes the app\'s own database engine without declaring how to move its data. Nothing was changed.';
  if (code === 'database-move-unsupported') return 'Update not possible in place: the new version moves the app\'s own database to a new engine, and this installation\'s database can\'t be moved automatically (see the Control Panel log). Nothing was changed.';
  if (code === 'own-database-storage-undeclared') return 'Update not possible in place: this app\'s own database does not keep its files in a declared volume of its own, so no restore point can be taken. Nothing was changed.';
  if (code === 'sql-migration-own-database-unsupported') return 'Update not possible in place: it runs an SQL migration, which an app with its own database can\'t use. Nothing was changed.';
  if (code === 'connection-interface-missing') return 'Update blocked: a connection of this app lost its network interface. Re-activate the connection, then update.';
  if (code === 'setup-changed') return SETUP_CHANGED;
  if (code === 'unsupported-storage-topology-change') return 'Update not possible in place: the new version changes where this app keeps its files (an update may only add a shared folder). Nothing was changed.';
  if (code === 'shared-folder-unavailable') return 'Update not started: a shared folder the new version uses may be on a storage location that is not connected. Connect it and try again. Nothing was changed.';
  if (code === 'shared-folder-path-in-use') return 'Update not possible in place: the new version mounts a shared folder where the app already keeps other files. Nothing was changed.';
  if (code === 'requires-newer-youeye') return 'Update blocked: the new version of this app needs a newer YouEye. Update YouEye in Settings, then update the app.';
  if (code === 'source-not-accepted') return 'Update blocked: this app comes from a Market source you have not accepted. Accept the source first (youeye market accept <source>).';
  if (code === 'source-unavailable') return 'Update blocked: this app\'s Market source is turned off or no longer configured. Choose a source for it on the app\'s page (or: youeye app source <app> <market id>).';
  if (code === 'not-in-market') return 'No update source: this native app is not in its Market; it keeps running as it is.';
  if (code === 'draft-needs-request') return 'Update not started: a newer draft is installed only when its AI agent asks to update it and you allow it on the box (Settings → Keys and access). Nothing was changed.';
  if (code === 'app_changed') return 'Update not started: the app changed since its update was allowed. Nothing was changed.';
  if (code === 'source-changed') return 'Update blocked: this app\'s Market source now points at another market than the app was installed from. Switch the app to that source on its page if you want its updates from there.';
  return UPDATE_FAILED;
}

/** Whether the update changed nothing and YouEye is starting its app again in the background. */
function startsAgain(result: { errorCode?: string; operationId?: string },
  operation: { id: string; committed?: boolean; recovering?: boolean } | null): boolean {
  return operation?.id === result.operationId && operation?.recovering === true && !operation.committed
    && result.errorCode !== 'recovery_required';
}

/**
 * What a failed update says. A recovery that failed comes first: the app is in maintenance, so no first failure's
 * "Nothing was changed" is true any more, unless nothing was and the app is started again in the background.
 * Otherwise a stop that timed out names its container (the provider's own message) and is not reported as a rollback:
 * nothing was changed.
 */
export function resultFailureMessage(result: { errorCode?: string; error?: string; operationId?: string },
  operation: { rolledBack: boolean; id: string; committed?: boolean; recoveryRequired?: boolean; recovering?: boolean } | null): string {
  if (result.errorCode === 'config-unreadable' && !result.operationId && result.error) return result.error;
  // Fixed sentences with the app's id, the address and what to do (AppProxyAddressError); refused before any operation.
  if (result.errorCode === 'proxy-address-unavailable' && !result.operationId && result.error) return result.error;
  const own = operation && operation.id === result.operationId ? operation : null;
  if (startsAgain(result, operation)) {
    const why = resultFailureMessage(result, null);
    return `${why === UPDATE_FAILED ? 'Update not started. Nothing was changed.' : why} ${STARTS_AGAIN}`;
  }
  if (result.errorCode === 'recovery_required' || own?.recoveryRequired
    || (own && !own.rolledBack && own.committed === false)) return RECOVERY_REQUIRED;
  if (result.errorCode === 'writer-stop-timeout') {
    return result.error?.startsWith('Update not started: ') ? result.error : publicUpdateFailure(result.errorCode);
  }
  // A secret the installed version uses is missing: the refusal's own message says what to do (a backup, or
  // `youeye app secret generate`); it names the app and the secrets, never a value.
  if (result.errorCode === 'installed-secret-missing' && result.error
    && /^The update of [a-z0-9][a-z0-9-]* stopped before changing anything: /.test(result.error)) return result.error;
  // A database move refused once the new engine ran: its own message names the extension or the majors (no data, no
  // address); the rollback put the old engine and files back before the database was touched.
  if (own?.rolledBack && MOVE_REFUSALS.has(result.errorCode ?? '') && result.error) {
    return `${result.error} The update was rolled back: the app runs its previous version, its database unchanged.`;
  }
  // A job of the new version failed: its name, and what it says to people itself (job-message.ts).
  if (own?.rolledBack && result.errorCode === 'app-job-failed' && /^The job [a-z0-9-]+ failed(?:: |$)/.test(result.error ?? '')) {
    return `${result.error}${/[.!?]$/.test(result.error!) ? '' : '.'} The update was rolled back: the app runs its previous version.`;
  }
  if (own?.rolledBack && result.errorCode === 'runtime-busy') return RUNTIME_BUSY;
  // The box was too busy for a command on the app's database: said with the command's name, for it is worth another try.
  const slow = timedOutDatabaseCommand(result.error);
  if (slow && (!own || own.rolledBack)) {
    return `The box was too busy: ${slow.command} on the app's database did not finish within ${slow.seconds} seconds. `
      + (own ? 'The update was rolled back: the app runs its previous version.' : 'The update was not started.') + ' Try again later.';
  }
  return own?.rolledBack ? ROLLED_BACK : publicUpdateFailure(result.errorCode);
}

const UPDATE_PENDING = 'Update pending. Check its status or retry recovery (youeye app recover <app>).';

/**
 * What an update says when its operation is still pending as it returns. An update that neither committed nor was
 * rolled back left the app in maintenance: that is `recovery_required`, whatever the result's own code. A committed
 * one names what did not finish; a rolled-back one only has cleanup left.
 */
export function pendingUpdateReport(operation: { committed: boolean; rolledBack: boolean; reopened?: boolean }):
  { message: string; code: 'operation_pending' | 'recovery_required' } {
  if (operation.committed) {
    return { message: operation.reopened ? COMMITTED_CLEANUP_PENDING : COMMITTED_PENDING, code: 'operation_pending' };
  }
  if (!operation.rolledBack) return { message: RECOVERY_REQUIRED, code: 'recovery_required' };
  return { message: UPDATE_PENDING, code: 'operation_pending' };
}

/** A `source-changed` refusal's own message names the market addresses (the owner's own settings); other errors get fixed copy. */
function failureMessage(code: unknown, error: unknown): string {
  return code === 'source-changed' && error instanceof Error && error.name === 'MarketSourceConsentError' ? error.message : publicUpdateFailure(code);
}

/**
 * What the last updates of an app said when they ended, as their stream (or JSON answer) said it: read from the app
 * queue's job files, so a client whose stream dropped, or a page opened after a Control Panel restart, learns the
 * update's own outcome, not only its operation record's (a step after the commit can still fail, and an operation can
 * stay pending once the update returned).
 */
export interface MarketUpdateResult {
  /** The journal operation the update created; null when it ended before one (refused, already up to date). */
  operationId: string | null;
  success: boolean;
  errorCode: string | null;
  message: string;
  at: string;
}

/** Results kept per app, newest last: a second update of the app must not hide the first one's from its follower. */
const KEPT_RESULTS = 5;

function resultOf(job: AppJobView): MarketUpdateResult | null {
  if (job.state === 'waiting' || job.state === 'running' || !job.result) return null;
  return {
    operationId: job.result.operationId ?? null,
    success: job.result.success,
    errorCode: job.result.errorCode && /^[A-Za-z0-9_-]{1,80}$/.test(job.result.errorCode) ? job.result.errorCode : null,
    message: forApp(job.result.message, job.appId),
    at: job.endedAt ?? job.queuedAt,
  };
}

export function getMarketUpdateResult(appId: string): MarketUpdateResult | null {
  return getMarketUpdateResults(appId).at(-1) ?? null;
}

/** The app's last few update results (kept a day), newest last. */
export function getMarketUpdateResults(appId: string): MarketUpdateResult[] {
  return appJobsOf(appId, 'update').map(resultOf).filter((result): result is MarketUpdateResult => result !== null)
    .slice(-KEPT_RESULTS);
}

/** Whether an update of the app waits or runs in the queue. */
export function isMarketUpdateRunning(appId: string): boolean {
  return activeAppJob(appId, ['update']) !== null;
}

/** Messages name the command to run with `<app>`; the app's own id goes in before a message leaves. */
function forApp(message: string, appId: string): string {
  return message.replaceAll('<app>', appId);
}

function thrownCode(error: unknown): string | null {
  return isLifecycleBusy(error) ? 'operation_in_progress'
    : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : null;
}

/** An update as its route checked it, kept in its job until it ends. `inputs` are values the owner typed. */
export interface UpdateJobRequest {
  appId: string;
  allowSetup?: boolean;
  /** The admin allows a release that widens what the app sees of the household folders (`folders-widened`). */
  allowFolders?: boolean;
  inputs?: Record<string, string>;
  /** The night's updates: only this version, else nothing changes (`version-changed`). */
  expectVersion?: string;
  /** The GPU switch (`app-gpu.ts`): the installed release set up again with it. */
  gpu?: boolean;
  /** Only this manifest of the app's source (the one the person allowed for their AI agent), else nothing changes. */
  expectManifestDigest?: string;
}

/** One SSE frame of an update stream (`event: update`). */
interface UpdateFrame { stage: string; message: string; progress?: number; extra?: Record<string, unknown> }

/** The stage the update is in (`updateStage`), and whether `message` is the updater's own text (`shown`), else the stage's. */
function stageFrame(appId: string, event: InstallEvent, current: AppUpdateStage | undefined, progress: number,
  operationId: string | undefined): { frame: UpdateFrame; progress: AppJobProgress } {
  // Provider messages can contain command output, paths or secrets: only the updater's own fixed texts (a database
  // move's stages, an image download's percentage) are shown as they are; any other event says the stage it is in.
  const shown = event.shown === true && !event.updateStage;
  const message = shown ? event.message : current ? APP_UPDATE_STAGE_TEXT[current] : 'Updating application...';
  const extra = { ...(current ? { updateStage: current } : {}), ...(shown ? { shown: true } : {}), ...(operationId ? { operationId } : {}) };
  return {
    frame: { stage: 'rebuilding', message: forApp(message, appId), progress, ...(Object.keys(extra).length ? { extra } : {}) },
    progress: { message, progress, stage: 'rebuilding', ...(current ? { updateStage: current } : {}), ...(shown ? { shown: true } : {}) },
  };
}

/** How an update ended, in every form its callers read: its stream's last frame, its JSON answer, its kept result. */
interface SettledUpdate {
  frame: UpdateFrame;
  json: { body: Record<string, unknown>; status: number };
  success: boolean;
  errorCode: string | null;
  message: string;
  operationId: string | null;
}

/** What a caller in this process gets from its own job's run (never written to disk). */
export interface UpdateJobValue {
  result: Awaited<ReturnType<typeof updateMarketApp>> | null;
  thrown?: unknown;
  threw: boolean;
  /** The update took the app's lifecycle, and the app's latest operation then (`onLocked`). */
  locked: boolean;
  before: string | null;
}

function settled(appId: string, frame: UpdateFrame, json: SettledUpdate['json'], record: Omit<SettledUpdate, 'frame' | 'json'>): SettledUpdate {
  return { frame: { ...frame, message: forApp(frame.message, appId) }, json, ...record, message: forApp(record.message, appId) };
}

function settleResult(appId: string, result: Awaited<ReturnType<typeof updateMarketApp>>,
  operation: ReturnType<typeof getAppUpdateOperation>): SettledUpdate {
  const operationId = result.operationId ?? null;
  if (operation?.pending) {
    if (!result.success) console.error(`[Market] Update of ${appId} is pending: ${result.errorCode ?? 'no code'}: ${result.error ?? ''}`);
    const report = startsAgain(result, operation)
      ? { message: resultFailureMessage(result, operation), code: 'operation_pending' as const } : pendingUpdateReport(operation);
    return settled(appId,
      { stage: 'pending', message: report.message, ...(report.code === 'recovery_required' ? { extra: { code: report.code } } : {}) },
      { body: { status: 'pending', ...report, message: forApp(report.message, appId) }, status: 409 },
      { success: false, errorCode: report.code, message: report.message, operationId });
  }
  if (!result.success) console.error(`[Market] Update of ${appId} did not succeed: ${result.errorCode ?? 'no code'}: ${result.error ?? ''}`);
  if (result.errorCode === 'setup-changed') {
    const message = forApp(SETUP_CHANGED, appId);
    return settled(appId,
      { stage: 'failed', message, progress: 100, extra: { code: 'setup-changed', setups: result.setups ?? [] } },
      { body: { status: 'error', code: 'setup-changed', error: message, message, setups: result.setups ?? [] }, status: 409 },
      { success: false, errorCode: 'setup-changed', message, operationId });
  }
  if (result.errorCode === 'folders-widened' || result.errorCode === 'folders-refused') {
    // Nothing was changed: a release that wants more of the household folders waits for the admin (allowFolders); one
    // the folders refuse says why. `manifestDigest` is what the allowed update asks for (expectManifestDigest).
    const code = result.errorCode;
    const message = forApp(result.error ?? 'This version wants more of the household folders', appId);
    const folders = {
      ...(result.householdFolders ? { householdFolders: result.householdFolders } : {}),
      ...(result.manifestDigest ? { manifestDigest: result.manifestDigest } : {}),
      ...(result.householdRefusals ? { householdRefusals: result.householdRefusals } : {}),
    };
    return settled(appId,
      { stage: 'failed', message, progress: 100, extra: { code, ...folders } },
      { body: { status: 'error', code, error: message, message, ...folders }, status: 409 },
      { success: false, errorCode: code, message, operationId });
  }
  if (result.errorCode === 'input-required' || result.errorCode === 'input-invalid') {
    // Nothing was changed: the app waits for the values. The message names inputs, never a value.
    const message = result.error ?? 'This version needs values from you';
    return settled(appId,
      { stage: 'failed', message, progress: 100, extra: { code: result.errorCode, inputs: result.inputs ?? [] } },
      { body: { status: 'error', code: result.errorCode, error: message, message, inputs: result.inputs ?? [] },
        status: result.errorCode === 'input-required' ? 409 : 400 },
      { success: false, errorCode: result.errorCode, message, operationId });
  }
  const message = result.success ? completedMessage(result) : resultFailureMessage(result, operation);
  // Settings says "still starting" in its own language, beside the rest of the message.
  const still = result.stillStarting
    ? { extra: { stillStarting: true, finished: forApp(completedMessage({ ...result, stillStarting: undefined }), appId) } } : {};
  return settled(appId,
    { stage: result.success ? 'completed' : 'failed', message, progress: 100, ...still },
    { body: { status: result.success ? 'success' : 'error', message: forApp(message, appId),
      previous_version: result.previousVersion, new_version: result.newVersion, ...(result.stillStarting ? { still_starting: true } : {}) },
    status: result.success ? 200 : result.errorCode === 'operation_in_progress' || result.errorCode === 'not-in-market'
      || result.errorCode === 'draft-needs-request' || result.errorCode === 'app_changed' ? 409 : 500 },
    { success: result.success, errorCode: result.errorCode ?? null, message, operationId });
}

function settleThrown(appId: string, error: unknown): SettledUpdate {
  logOperationFailure(`Update of ${appId}`, error);
  // Only known public codes select copy; never serialize an exception.
  const code = thrownCode(error);
  const message = failureMessage(code, error);
  return settled(appId,
    { stage: 'failed', message, ...(code === 'source-changed' ? { extra: { code } } : {}) },
    { body: { status: 'error', code: code ?? undefined, message: forApp(message, appId) },
      status: code === 'operation_in_progress' ? 409
        : code === 'source-not-accepted' || code === 'source-unavailable' || code === 'source-changed' ? 403 : 500 },
    { success: false, errorCode: code, message, operationId: null });
}

/** An update that ends before it starts (its turn came and its check failed). */
function refused(appId: string, code: string, message: string, status: number): SettledUpdate {
  return settled(appId, { stage: 'failed', message, extra: { code } },
    { body: { status: 'error', code, error: forApp(message, appId), message: forApp(message, appId) }, status },
    { success: false, errorCode: code, message, operationId: null });
}

/** Percent of an updater event, below 100 until the update has ended. */
function percent(event: InstallEvent): number {
  return event.totalSteps > 0 ? Math.max(0, Math.min(99, Math.round(event.step / event.totalSteps * 100))) : 0;
}

/** Hooks a caller in this process gives its own job: functions are never written to the job file. */
interface UpdateJobHooks {
  onLocked?: () => void;
  /** The update is finished and recorded; the job may still wait until the app answers. */
  onFinished?: (result: Awaited<ReturnType<typeof updateMarketApp>>) => void;
}
const HOOKS = Symbol.for('youeye.market.update-job-hooks');
function jobHooks(): Map<string, UpdateJobHooks> {
  const holder = globalThis as typeof globalThis & { [HOOKS]?: Map<string, UpdateJobHooks> };
  return holder[HOOKS] ??= new Map();
}

/**
 * The queue's runner for an update, at its turn: checked again (a pending operation, the app still installed), then
 * the update transaction as it always ran, its progress sent to the job's followers, its outcome kept in the job.
 */
export async function runUpdateJob(job: AppJobRecord, context: AppJobContext): Promise<AppJobOutcome> {
  const request = (job.request ?? {}) as Partial<UpdateJobRequest>;
  const appId = job.appId;
  const value: UpdateJobValue = { result: null, threw: false, locked: false, before: null };
  let outcome: SettledUpdate | null = null;
  try {
    const operation = getAppUpdateOperation(appId);
    if (operation?.pending) {
      outcome = refused(appId, 'operation_pending',
        'An update is pending. Check its status or retry recovery (youeye app recover <app>).', 409);
    } else if (!(await getInstalledApp(appId))) {
      outcome = refused(appId, 'not-installed', 'The app is not installed any more; nothing was updated.', 404);
    }
  } catch (error) {
    logOperationFailure(`Reading the update status of ${appId}`, error);
    outcome = refused(appId, 'status-unavailable', 'Update status is unavailable; nothing was updated.', 503);
  }
  if (!outcome) {
    let streamedOperation: string | undefined;
    let stage: AppUpdateStage | undefined;
    const hooks = jobHooks().get(job.id);
    const config = {
      appId,
      allowSetup: request.allowSetup === true,
      ...(request.allowFolders === true ? { allowFolders: true } : {}),
      ...(request.inputs && Object.keys(request.inputs).length ? { inputs: request.inputs } : {}),
      ...(typeof request.expectVersion === 'string' ? { expectVersion: request.expectVersion } : {}),
      ...(typeof request.gpu === 'boolean' ? { gpu: request.gpu } : {}),
      ...(typeof request.expectManifestDigest === 'string' ? { expectManifestDigest: request.expectManifestDigest } : {}),
      onLocked: () => {
        value.locked = true;
        try { value.before = getAppUpdateOperation(appId)?.id ?? null; } catch { value.before = null; }
        hooks?.onLocked?.();
      },
      // Finished, and only waiting until the app answers: the platform is free again (a System update need not wait for
      // it), and a Control Panel that restarts now finds the update done, not interrupted.
      onFinished: (result: Awaited<ReturnType<typeof updateMarketApp>>) => {
        try {
          const finished = settleResult(appId, result, getAppUpdateOperation(appId));
          if (finished.success) {
            context.releaseHold?.({ state: 'done', message: finished.message, ...(finished.operationId ? { operationId: finished.operationId } : {}) });
          }
        } catch (error) {
          logOperationFailure(`Reading the update status of ${appId}`, error);
        }
        hooks?.onFinished?.(result);
      },
    };
    try {
      // The app's own lock can still be held a moment by a start, a stop or a connection change: waited for as a
      // person's operation waits (30 s), the platform lifecycle already the job's.
      const result = await withUserOperationLockWait(() => updateMarketApp(config, (event) => {
        // While this update holds the app's lock, a pending operation of the app is this update's: its id goes
        // with the progress, so a client whose stream drops later knows which result is its own.
        if (!streamedOperation) {
          try { streamedOperation = getAppUpdateOperation(appId)?.pending ? getAppUpdateOperation(appId)?.id : undefined; }
          catch { /* the next event tries again */ }
        }
        if (event.updateStage) stage = event.updateStage;
        const { frame, progress } = stageFrame(appId, event, stage, percent(event), streamedOperation);
        context.emit(frame, progress);
      }));
      value.result = result;
      outcome = settleResult(appId, result, getAppUpdateOperation(appId));
    } catch (error) {
      value.thrown = error;
      value.threw = true;
      outcome = settleThrown(appId, error);
    }
  }
  return {
    state: outcome.success ? 'done' : 'failed',
    ...(outcome.success ? {} : { reason: outcome.message }),
    result: {
      success: outcome.success, errorCode: outcome.errorCode, message: outcome.message, operationId: outcome.operationId,
      extra: { frame: outcome.frame, json: outcome.json },
    },
    value,
  };
}

let registered = false;
/** The queue runs updates with `runUpdateJob` (instrumentation, before the queue starts). */
export function registerUpdateJobs(): void {
  if (registered) return;
  registered = true;
  registerAppJobExecutor('update', {
    run: runUpdateJob,
    interrupted: 'The Control Panel restarted during the update; the update\'s own recovery finished it or keeps the '
      + 'app in maintenance (youeye app recover <app>).',
  });
}

/** The app's name as installed (its frozen manifest), else its id. */
async function installedName(appId: string): Promise<string> {
  try {
    const { readInstalledAppManifest } = await import('@/lib/market/frozen-manifest');
    return (await readInstalledAppManifest(appId)).metadata.name || appId;
  } catch {
    return appId;
  }
}

/** Queue an update; a caller that needs no stream (the night's updates, the GPU switch) then awaits `waitForAppJob`. */
export async function queueMarketUpdate(request: UpdateJobRequest, origin: 'user' | 'background',
  hooks?: UpdateJobHooks): Promise<{ job: AppJobView; joined: boolean }> {
  const queued = enqueueAppJob({
    kind: 'update', appId: request.appId, name: await installedName(request.appId), origin,
    request: { ...request } as unknown as Record<string, unknown>,
  });
  if (hooks && !queued.joined) jobHooks().set(queued.job.id, hooks);
  if (hooks) void waitForAppJob(queued.job.id).then(() => jobHooks().delete(queued.job.id));
  return queued;
}

/**
 * Queue an update and wait for it, as a caller without a stream does: the update's own result and what it threw, as
 * calling `updateMarketApp` gave them. A job cancelled before it ran (a restart, a removal of the app) throws busy.
 * Nobody watches a background update: its caller gets the result as soon as the update is finished, before the job
 * waits until the app answers, so what the caller records (the night's history) does not hang on that wait.
 */
export async function runQueuedUpdate(request: UpdateJobRequest, origin: 'user' | 'background',
  hooks?: { onLocked?: () => void }): Promise<Awaited<ReturnType<typeof updateMarketApp>>> {
  let finish: (result: Awaited<ReturnType<typeof updateMarketApp>>) => void = () => {};
  const finished = new Promise<Awaited<ReturnType<typeof updateMarketApp>>>((resolve) => { finish = resolve; });
  const { job } = await queueMarketUpdate(request, origin, origin === 'background' ? { ...hooks, onFinished: finish } : hooks);
  const ended = waitForAppJob(job.id);
  const first = await Promise.race([finished.then((result) => ({ result })), ended.then((outcome) => ({ outcome }))]);
  if ('result' in first) return first.result;
  const outcome = first.outcome;
  const value = outcome.value as UpdateJobValue | undefined;
  if (value?.threw) throw value.thrown;
  if (value?.result) return value.result;
  // The queue stopped (the Control Panel's start gave up) before it ran: refused with that reason, not busy.
  if (outcome.result?.errorCode === 'queue_stopped') throw new AppQueueStoppedError(outcome.reason);
  // Ended before it ran (cancelled by a removal or a restart, or its runner failed): the caller's busy answer.
  throw Object.assign(new Error(outcome.reason ?? 'The update did not run'),
    { name: 'AppLifecycleBusyError', code: 'operation_in_progress' });
}

/** The words of a waiting job's place, for a client that shows the message as it is (the CLI). */
function waitingMessage(job: AppJobView): string {
  if (job.blockedBy === 'backup') return 'Waiting: a backup or a restore runs';
  if (job.blockedBy === 'system') return 'Waiting: a System update runs first';
  if (job.blockedBy === 'starting') return 'Waiting: the box is still starting (Pi-hole does not answer yet)';
  if (job.blockedBy === 'address') return 'Waiting: the box\'s address changes';
  if (!job.after) return 'Waiting its turn';
  return `Waiting, after ${job.after.name}`;
}

function queuedExtra(job: AppJobView): Record<string, unknown> {
  return {
    jobId: job.id, position: job.position ?? 1,
    after: job.after ? { appId: job.after.appId, name: job.after.name, kind: job.after.kind } : null,
    ...(job.blockedBy ? { blockedBy: job.blockedBy } : {}),
  };
}

export async function handleMarketUpdate(req: NextRequest, routeAppId?: string, format: 'sse' | 'json' = 'sse') {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  // The verifier also supports authenticated CLI credentials without a cookie.
  if (!(await verifyCSRFToken(req.headers.get('X-CSRF-Token') || ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const parsed = await req.json().catch(() => routeAppId ? {} : null);
  const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? { ...parsed, ...(routeAppId ? { appId: routeAppId } : {}) } : null;
  if (!body || typeof body.appId !== 'string'
    || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(body.appId)) {
    return NextResponse.json({ error: 'Invalid update request' }, { status: 400 });
  }
  const appId: string = body.appId;
  if ((body.allowSetup !== undefined && typeof body.allowSetup !== 'boolean')
    || (body.allowFolders !== undefined && typeof body.allowFolders !== 'boolean')) {
    return NextResponse.json({ error: 'Invalid update request' }, { status: 400 });
  }
  // Only this manifest (what the person allowed): a caller narrows the update to it. A draft updates only with it
  // (an agent's update_app request the person allowed sends it); without it the update is refused.
  if (body.expectManifestDigest !== undefined && (typeof body.expectManifestDigest !== 'string' || !/^[A-Za-z0-9:._-]{1,100}$/.test(body.expectManifestDigest))) {
    return NextResponse.json({ error: 'Invalid update request' }, { status: 400 });
  }
  // The values the owner gives for inputs the new version adds (`inputs:`); checked against the manifest by the update.
  let inputs: Record<string, string> | undefined;
  try {
    inputs = body.inputs === undefined ? undefined : readInputValues(body.inputs) as Record<string, string>;
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid values', code: 'input-invalid' }, { status: 400 });
  }
  const request: UpdateJobRequest = { appId, allowSetup: body.allowSetup === true,
    ...(body.allowFolders === true ? { allowFolders: true } : {}), ...(inputs && Object.keys(inputs).length ? { inputs } : {}),
    ...(typeof body.expectManifestDigest === 'string' ? { expectManifestDigest: body.expectManifestDigest } : {}) };
  try {
    if (getAppUpdateOperation(appId)?.pending) {
      return NextResponse.json({
        error: `An update is pending. Check its status or retry recovery (youeye app recover ${appId}).`,
        code: 'operation_pending',
      }, { status: 409 });
    }
    if (!(await getInstalledApp(appId))) {
      return NextResponse.json({ error: 'Installed app not found' }, { status: 404 });
    }
  } catch (error) {
    logOperationFailure(`Reading the update status of ${appId}`, error);
    return NextResponse.json({ error: 'Update status is unavailable' }, { status: 503 });
  }

  let job: AppJobView;
  try {
    ({ job } = await queueMarketUpdate(request, 'user'));
  } catch (error) {
    if (isAppQueueStopped(error)) return NextResponse.json({ error: error.message, code: error.code }, { status: 503 });
    logOperationFailure(`Queueing the update of ${appId}`, error);
    return NextResponse.json({ error: 'The update could not be queued; the cause is in the Control Panel log.' }, { status: 503 });
  }

  if (format === 'json') {
    // The job is the answer: the screens follow it in the queue (GET /api/market/queue) and its end in the status.
    return NextResponse.json({ status: 'queued', job }, { status: 202 });
  }

  const encoder = new TextEncoder();
  let stop: (() => void) | null = null;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let lastPlace = '';
      const send = (frame: UpdateFrame) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: update\ndata: ${JSON.stringify({
            stage: frame.stage, message: frame.message, progress: frame.progress, ...frame.extra,
          })}\n\n`));
        } catch { /* The job continues after a client disconnect. */ }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        stop?.();
        try { controller.close(); } catch { /* already closed */ }
      };
      stop = subscribeAppJob(job.id, (event) => {
        if (event.type === 'queued') {
          // Said once per place (a job ahead that ended moves it up).
          const place = `${event.job.position}:${event.job.after?.id ?? ''}:${event.job.blockedBy ?? ''}`;
          if (place === lastPlace) return;
          lastPlace = place;
          send({ stage: 'queued', message: waitingMessage(event.job), extra: queuedExtra(event.job) });
        } else if (event.type === 'progress') {
          send(event.event as UpdateFrame);
        } else if (event.type === 'ended') {
          const frame = event.outcome.result?.extra?.frame as UpdateFrame | undefined;
          send(frame ?? { stage: 'failed', message: forApp(event.outcome.reason ?? 'The update did not run.', appId),
            extra: { code: event.outcome.result?.errorCode ?? (event.outcome.state === 'cancelled' ? 'cancelled' : undefined) } });
          close();
        }
      });
      if (closed) stop();
    },
    cancel() {
      // The client went away: the update keeps its place and runs; only this stream stops following it.
      stop?.();
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    },
  });
}
