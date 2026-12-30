import { NextRequest } from 'next/server';
import { holdPlatformLifecycle, withUserOperationLockWait, type PlatformLifecycleHold } from '@/lib/market/update-admission';
import { isLifecycleBusy } from '@/lib/http/lifecycle-busy';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { fullRestore, holdRestoreServices, restoreApps, rollBackRestore } from '@/lib/backup/full-restore';
import {
  backupSetPath,
  readRestoreStatus,
  recoveryImportErrorMessage,
  recoveryPointBusy,
  validateBackupPassphrase,
  validateRestoreOperationId,
  withRestoreLock,
  holdBackupOperations,
  writeRestoreStatus,
  type RestoreStatusRecord,
  createPlatformBackup,
  preservePreRestoreBackup,
  type BackupSetRecord,
} from '@/lib/backup/platform-backup';
import { spineClient } from '@/lib/spine/client';
import type { BackupEvent, FullRestoreProgress } from '@/lib/backup/types';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { listInstalledApps } from '@/lib/market/metadata';
import {
  discardSharedFolderCopies,
  parseSharedFolderSelection,
  prepareSharedFolderCopies,
  restorableSharedFolders,
  restoreSharedFolders,
  type PreparedSharedFolder,
} from '@/lib/backup/shared-restore';
import {
  discardHomeFolderCopies,
  parseHomeFolderSelection,
  prepareHomeFolderCopies,
  restorableHomeFolders,
  restoreHomeFolders,
  type PreparedHomeFolder,
} from '@/lib/backup/home-restore';
import { rm } from 'node:fs/promises';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return new Response('Admin access required', { status: 403 });
  let operationId: string;
  try {
    operationId = validateRestoreOperationId(request.nextUrl.searchParams.get('operationId'));
  } catch (error) {
    return new Response(error instanceof Error ? error.message : 'Invalid restore status request', { status: 400 });
  }
  const status = await readRestoreStatus(operationId);
  if (!status) return new Response('Restore operation not found', { status: 404 });
  return Response.json(status, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return new Response('Admin access required', { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return new Response('Invalid CSRF token', { status: 403 });
  }
  // The platform lifecycle is held from here until the restore and its rollback have ended, as an install holds it:
  // the recovery point is first imported from the drive, before the restore takes the backup operation lock, and
  // Spine's Control Panel restart (which waits for either lock) must not stop the Control Panel under that import.
  // Everything below runs inside the hold; the restore's own lifecycle locks reuse it.
  let hold: PlatformLifecycleHold;
  try {
    hold = await withUserOperationLockWait(() => holdPlatformLifecycle());
  } catch (error) {
    logOperationFailure('Admitting a restore', error);
    if (isLifecycleBusy(error)) return new Response('Another operation is in progress. Try again in a moment.', { status: 409 });
    // A System update, its recovery or an independent copy owns the platform: its own reason, which names no secret.
    if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') return new Response(error.message, { status: 409 });
    return new Response('The restore could not start; the cause is in the Control Panel log.', { status: 500 });
  }
  let streaming = false;
  try {
    return await hold.run(() => admittedRestore(request, hold, () => { streaming = true; }));
  } finally {
    if (!streaming) hold.release();
  }
}

/** The restore request under its platform lifecycle hold; `streaming` hands the hold to the restore's stream. */
async function admittedRestore(request: NextRequest, hold: PlatformLifecycleHold, streaming: () => void): Promise<Response> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.backupId !== 'string' || typeof body.mediaId !== 'string' || body.confirm !== true) {
	return new Response('A confirmed backup drive and recovery point are required', { status: 400 });
  }
  let passphrase: string;
  let backupPath = '';
  let operationId: string;
  try {
    passphrase = validateBackupPassphrase(body.passphrase);
    operationId = validateRestoreOperationId(body.operationId);
  } catch (error) {
    return new Response(error instanceof Error ? error.message : 'Invalid restore request', { status: 400 });
  }
  const catalog = await spineClient.getExternalRecoveryPoints(body.mediaId).catch(() => ({ recovery_points: [] }));
  const point = catalog.recovery_points.find(item => item.backup_id === body.backupId);
  if (!point) return new Response('Completed backup not found on the selected drive', { status: 404 });
  try {
    const imported = await spineClient.importBackupSet({ media_id: body.mediaId, backup_id: body.backupId, passphrase });
    backupPath = imported.backup_path;
  } catch (error) {
    const message = recoveryImportErrorMessage(error);
    if (recoveryPointBusy(error)) return Response.json({ error: message, code: 'drive-busy' }, { status: 409 });
    return new Response(message, { status: 400 });
  }
  const record = { schema: 'youeye.backup.set.v1' as const, id: point.backup_id, createdAt: point.created_at, completedAt: point.created_at, status: 'completed' as const, appCount: point.apps.length, apps: point.apps, mediaId: body.mediaId, sizeBytes: point.size_bytes };
  const appIds = Array.isArray(body.appIds) && body.appIds.every((appId: unknown) => typeof appId === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(appId))
    ? body.appIds as string[]
    : [];
  if (new Set(appIds).size !== appIds.length || appIds.some(appId => !(record.apps ?? []).includes(appId))) {
    return new Response('Restore selection contains an unavailable app', { status: 400 });
  }
  const restoreCore = body.restoreCore === true;
  // Shared folders are restored only when picked: from the point's own copies, or for an older point from the
  // backups of the apps that use them here.
  const sharedFolders = parseSharedFolderSelection(body.sharedFolders);
  if (!sharedFolders) return new Response('Restore selection contains an invalid shared folder', { status: 400 });
  if (sharedFolders.length) {
    const offered = restorableSharedFolders(point, await listInstalledApps()).map(folder => folder.name);
    if (sharedFolders.some(name => !offered.includes(name))) {
      return new Response('Restore selection contains a shared folder this recovery point does not hold', { status: 400 });
    }
  }
  // People's Homes likewise, only when picked, from the point's own copies.
  const homeFolders = parseHomeFolderSelection(body.homeFolders);
  if (!homeFolders) return new Response('Restore selection contains an invalid Home folder', { status: 400 });
  if (homeFolders.length) {
    const offered = restorableHomeFolders(point, new Map()).map(home => home.person);
    if (homeFolders.some(person => !offered.includes(person))) {
      return new Response('Restore selection contains a Home folder this recovery point does not hold', { status: 400 });
    }
  }
  if (!restoreCore && appIds.length === 0 && sharedFolders.length === 0 && homeFolders.length === 0) {
    return new Response('Select at least one app, shared folder or Home folder to restore', { status: 400 });
  }
  const restoresApps = restoreCore || appIds.length > 0;
  const picked = [appIds.length ? 'apps' : '', sharedFolders.length ? 'shared folders' : '', homeFolders.length ? 'Home folders' : '']
    .filter(Boolean);
  const done = restoreCore ? 'Restore completed. The server interface is restarting.'
    : homeFolders.length ? `Selected ${new Intl.ListFormat('en', { type: 'conjunction' }).format(picked)} restored.`
    : appIds.length && sharedFolders.length ? 'Selected apps and shared folders restored.'
    : appIds.length ? 'Selected apps restored.' : 'Selected shared folders restored.';

  const startedAt = new Date().toISOString();
  const restoreStatus: RestoreStatusRecord = {
    schema: 'youeye.backup.restore-status.v1',
    operationId,
    backupId: record.id,
    status: 'running',
    message: 'Validating encrypted backup',
    startedAt,
    updatedAt: startedAt,
  };
  await writeRestoreStatus(restoreStatus);

  let streamOpen = true;
  const stream = new ReadableStream({
    // Started inside the hold (a stream starts as it is made), so the locks taken below reuse its admission.
    async start(controller) {
      const encoder = new TextEncoder();
      const sendChunk = (chunk: string) => {
        if (!streamOpen) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          // Caddy is intentionally restarted during restore. Losing the optional
          // progress stream must never abort the durable restore operation.
          streamOpen = false;
        }
      };
      const send = (event: Record<string, unknown>) => sendChunk(`data: ${JSON.stringify(event)}\n\n`);
	  let rollbackPath = '';
	  let rollbackApps: string[] = [];
	  let preRestore: BackupSetRecord | null = null;
	  const progress: FullRestoreProgress = { changed: false, stoppedServices: [] };
	  let sharedCopies: PreparedSharedFolder[] = [];
	  let homeCopies: PreparedHomeFolder[] = [];
	  // Set once the apps and the core are restored: a shared folder or Home that fails after that rolls nothing back.
	  let restored = !restoresApps;
	  // Apps that are back with AI off: YouEye AI could not connect them again.
	  let aiOff: string[] = [];
	  // The watchdog stays out of the core services from here until the restore and its rollback have ended.
	  const releaseServices = restoreCore ? await holdRestoreServices() : () => undefined;
	  // The folders' copies wait in staging between the steps below: one restore until its end, for the staging sweep too.
	  const releaseOperations = holdBackupOperations();
	  // Each step goes to the Control Panel's log, the rollback's too: its events reach no client.
	  const logged = (phase: string) => (event: BackupEvent) =>
		console.log(`[restore] ${phase} ${operationId}: ${event.stage}: ${event.message}`);
      try {
		if (sharedFolders.length) {
		  // Every picked folder's copy is decrypted and checked first: a set without one changes nothing.
		  const installed = await listInstalledApps();
		  sharedCopies = await withUserOperationLockWait(() => withRestoreLock(() => prepareSharedFolderCopies(
			{ backupPath, passphrase, groups: sharedFolders, installed },
			event => send({ status: event.status, stage: event.stage, message: event.message, progress: event.progress }))));
		}
		if (homeFolders.length) {
		  // So is every picked Home's.
		  homeCopies = await withUserOperationLockWait(() => withRestoreLock(() => prepareHomeFolderCopies(
			{ backupPath, passphrase, people: homeFolders },
			event => send({ status: event.status, stage: event.stage, message: event.message, progress: event.progress }))));
		}
		if (restoreCore) {
		  // The checks that can refuse the restore run first, so a refusal does not cost the pre-restore backup.
		  await withUserOperationLockWait(() => withRestoreLock(() =>
			fullRestore({ backupPath, passphrase, appIds, checkOnly: true }, () => undefined)));
		  send({ status: 'progress', stage: 'rollback-point', message: 'Protecting the current server state before restore', progress: 1 });
		  const rollback = await createPlatformBackup({ passphrase, reason: 'pre-restore' }, () => undefined);
		  rollbackPath = backupSetPath(rollback.id);
		  rollbackApps = rollback.apps ?? [];
		  preRestore = rollback;
		}
        await withUserOperationLockWait(() => withRestoreLock(async () => {
		  const relay = (event: BackupEvent) => {
			if (restoreCore) logged('restore')(event);
			if (event.aiOff) aiOff.push(event.aiOff);
			send({
			  step: event.step,
			  totalSteps: event.totalSteps,
			  status: event.status,
			  stage: event.stage,
			  message: event.message,
			  progress: event.progress,
			});
		  };
          if (restoreCore) {
            await fullRestore({ backupPath, passphrase, appIds, progress }, relay);
          } else if (appIds.length) {
            await restoreApps({ backupPath, passphrase, appIds }, relay);
          }
          restored = true;
          // After the apps and the core: the apps on a folder are stopped for its swap and started again.
          if (sharedCopies.length) await restoreSharedFolders(sharedCopies, relay);
          // Then the Homes, after the people they belong to: Drive is stopped for each swap and started again.
          if (homeCopies.length) await restoreHomeFolders(homeCopies, relay);
        }));
        const completedAt = new Date().toISOString();
        await writeRestoreStatus({
          ...restoreStatus,
          status: 'completed',
          message: done,
          ...(aiOff.length ? { aiOff } : {}),
          updatedAt: completedAt,
          completedAt,
        });
        if (restoreCore) await spineClient.restartControl(5);
		if (rollbackPath) await rm(rollbackPath, { recursive: true, force: true }).catch(() => undefined);
        send({ status: 'completed', stage: 'completed', message: restoreCore ? 'Restore completed. Server interface restart scheduled.' : done, progress: 100 });
        sendChunk('data: [DONE]\n\n');
      } catch (error) {
		let message = error instanceof Error ? error.message : 'Restore failed';
		logOperationFailure(`Restore ${operationId}`, error);
		// The rollback is a restore of the pre-restore backup that, like the failed restore, keeps every app that was
		// not being restored; it is tried a second time if it fails. A restore refused before it changed anything is
		// not rolled back at all.
		if (restored && restoresApps) {
		  // The apps and the core are restored; only a shared folder or a Home failed, and that one is as it was.
		  message = `${restoreCore ? 'The server was' : 'The selected apps were'} restored, but ${message}`;
		  if (restoreCore) {
			await spineClient.restartControl(5).catch(error => logOperationFailure(`Restore ${operationId} restart`, error));
			if (rollbackPath) await rm(rollbackPath, { recursive: true, force: true }).catch(() => undefined);
		  }
		} else if (restoreCore && rollbackPath && progress.changed) {
		  // What the rollback puts back counts now.
		  aiOff = [];
		  const log = logged('rollback');
		  send({ status: 'progress', stage: 'rollback', message: 'Restore failed; returning the server to its previous state', progress: 98 });
		  try {
			const outcome = await withUserOperationLockWait(() => withRestoreLock(() => rollBackRestore(
			  { passphrase, appIds, progress }, { backupPath: rollbackPath, apps: rollbackApps },
			  event => { log(event); if (event.aiOff) aiOff.push(event.aiOff); })));
			if (typeof outcome === 'object') {
			  // Apps the rollback installed again but whose later step failed stay installed; the pre-restore backup is
			  // kept as for a failed rollback, in case their data is not all back.
			  const where = preRestore ? await preservePreRestoreBackup(preRestore, body.mediaId, passphrase)
				: `kept on the server in ${rollbackPath}`;
			  message = `Restore failed and the previous server state was recovered: ${message}. Some apps are back from `
				+ `their state before the restore, but not checked: ${outcome.keptAppWarnings.join('; ')}. The state from `
				+ `before the restore is ${where}`;
			} else {
			  await rm(rollbackPath, { recursive: true, force: true }).catch(() => undefined);
			  message = `Restore failed and the previous server state was recovered: ${message}`;
			}
		  } catch (rollbackError) {
			// The pre-restore backup holds the apps that were being replaced: it goes to the backup drive, where it
			// can be restored like any recovery point.
			const where = preRestore ? await preservePreRestoreBackup(preRestore, body.mediaId, passphrase)
			  : `kept on the server in ${rollbackPath}`;
			message = `Restore failed (${message}); automatic rollback also failed (${rollbackError instanceof Error ? rollbackError.message : rollbackError}). `
			  + `The apps that were not being restored are still installed; the state from before the restore is ${where}`;
		  }
		} else if (restoreCore && !progress.changed) {
		  if (rollbackPath) await rm(rollbackPath, { recursive: true, force: true }).catch(() => undefined);
		  message = `Restore refused, nothing on the server was changed: ${message}`;
		}
        const completedAt = new Date().toISOString();
        await writeRestoreStatus({
          ...restoreStatus,
          status: 'failed',
          message,
          error: message,
          ...(aiOff.length ? { aiOff } : {}),
          updatedAt: completedAt,
          completedAt,
        }).catch(() => undefined);
        send({ status: 'error', stage: 'failed', message });
      } finally {
		releaseServices();
		await discardSharedFolderCopies(sharedCopies);
		await discardHomeFolderCopies(homeCopies);
		releaseOperations();
		hold.release();
        if (streamOpen) {
          try {
            controller.close();
          } catch {
            // The client already disconnected; durable status is authoritative.
          }
        }
        streamOpen = false;
      }
    },
    cancel() {
      streamOpen = false;
    },
  });
  streaming();
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } });
}
