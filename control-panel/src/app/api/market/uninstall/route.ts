/**
 * Unified Market uninstall API.
 * Removes an installed app (Market-installed or native) and all its resources.
 *
 * POST /api/market/uninstall
 * Body: { appId, keepData?: boolean }
 *
 * keepData = true (default): removes container, Caddy route, identity provider entries, DNS
 *                              but preserves volume data for reinstall
 * keepData = false:            removes everything including data volumes and shared DB
 *
 * An install or update of the app (or a bundle with it) that waits in the app queue does not start during the removal and
 * is cancelled once it worked; the answer says so (`cancelledJobs`).
 */

import { NextRequest, NextResponse } from 'next/server';
import { uninstallApp } from '@/lib/market/uninstaller';
import { emitEvent } from '@/lib/events/emitter';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken } from '@/lib/auth/session';
import { isRestoreInstallCleanupPending, logOperationFailure } from '@/lib/market/install-tracker';
import { withUserOperationLockWait } from '@/lib/market/update-admission';
import { isLifecycleBusy, removalBusyMessage } from '@/lib/http/lifecycle-busy';
import { keepRecordedOf } from '@/lib/incus/app-network';
import { holdAppJobs } from '@/lib/market/app-queue';

export async function POST(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') || '')) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }

  let body: { appId?: string; keepData?: boolean; force?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.appId) {
    return NextResponse.json({ error: 'Missing appId' }, { status: 400 });
  }
  if (typeof body.appId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(body.appId)) {
    return NextResponse.json({ error: 'Invalid appId' }, { status: 400 });
  }

  // While the app is removed, its waiting install or update (or a bundle with it) keeps its place but does not start;
  // once the app is gone they would only fail at their turn (or bring the app back): cancelled then, and said. A
  // removal that failed or was refused lets them carry on.
  const held = holdAppJobs(body.appId);
  const cancelQueued = (appId: string): { cancelledJobs: Array<{ id: string; kind: string; name: string }>; notice: string } | Record<string, never> => {
    try {
      const jobs = held.cancel('Cancelled: the app was removed before its turn');
      if (!jobs.length) return {};
      return {
        cancelledJobs: jobs.map((job) => ({ id: job.id, kind: job.kind, name: job.name })),
        notice: `Cancelled what waited in the queue for it: ${jobs.map((job) => `the ${job.kind} of ${job.name}`).join(', ')}.`,
      };
    } catch (error) {
      logOperationFailure(`Cancelling the queued jobs of ${appId}`, error);
      held.release();
      return {};
    }
  };

  const requestedAt = Date.now();
  // Removed with its data as an admin asked: its copies from before a restore go too. Only here: a removal that a restore,
  // an install or a recovery makes for itself keeps them.
  const removeCopies = () => import('@/lib/backup/leftovers')
    .then(({ removeCopiesOfApp }) => removeCopiesOfApp(body.appId!, { madeBefore: requestedAt })).catch(() => undefined);

  try {
    const keepData = body.keepData ?? true;

    // The uninstaller decides from the app's install.json (never the live catalog):
    // delete-data removes the app's own database and role, volumes, secrets and CA directory.
    const appId = body.appId;
    const { pendingRemovalUpdate } = await import('@/lib/market/update-removal');
    const pending = pendingRemovalUpdate(appId);
    if (body.force === true && !pending) {
      // For what the normal removal refuses (a broken install record or ownership data): remove what carries this
      // app's id and recorded installation id, and report exactly what was and wasn't removed.
      // Only for a broken or unfinished install: an intact app goes through the normal removal, which keeps its
      // ownership checks and the retained-data path.
      // Whether --force applies is decided inside cleanupAppByScan, under the app's lifecycle lock.
      const { cleanupAppByScan } = await import('@/lib/market/reconciler');
      // The command a cut install's refusal names (install-tracker.ts): a restore's install stays restorable after it.
      const forRestore = isRestoreInstallCleanupPending(appId);
      const cleaned = await withUserOperationLockWait(() => cleanupAppByScan(appId, { keepData, force: true, forRestore }));
      if (cleaned.unresolved.length) logOperationFailure(`Forced removal of ${appId}`, new Error(cleaned.unresolved.join('; ')));
      // A keep request that came in while it ran stopped it before the data: the reply says so.
      if (!keepData && !forRestore && cleaned.unresolved.length === 0) await removeCopies();
      const kept = cleaned.unresolved.some((line) => line.startsWith(`data:${appId}:kept,`));
      return NextResponse.json({ success: cleaned.unresolved.length === 0, removed: cleaned.repaired, errors: cleaned.unresolved,
        ...(kept ? { code: 'kept_during_removal' } : {}), ...(cleaned.unresolved.length === 0 ? cancelQueued(appId) : {}) },
        { status: cleaned.unresolved.length === 0 ? 200 : 409 });
    }
    const result = await withUserOperationLockWait(() => uninstallApp(appId,
      { keepData, ...(pending ? { recoveryId: pending.id } : {}) }));
    if (!result.success) {
      logOperationFailure(`Uninstall of ${appId}`, new Error(result.errors.join('; ')));
    }
    if (result.success) {
      if (!keepData && result.verification.dataRemoved === true) await removeCopies();
      emitEvent('app.uninstalled', { appId: body.appId, keepData });
    }
    const cancelled = result.success ? cancelQueued(appId) : {};
    return NextResponse.json({ ...result, ...(result.keptForKeepRequest ? { code: 'kept_during_removal' }
      : !pending && result.errors.some(line => line.startsWith('No install record')) ? { code: 'broken_install' } : {}), ...cancelled },
      { status: result.success ? 200 : 409 });
  } catch (err) {
    logOperationFailure(`Uninstall of ${body.appId}`, err);
    if (err instanceof Error && 'code' in err && err.code === 'recovery_required') {
      return NextResponse.json({ success: false, errors: [err.message], error: err.message, code: err.code }, { status: 409 });
    }
    if (isLifecycleBusy(err)) {
      // A keep-data request says whether its keep was recorded before it waited.
      const keepRecorded = keepRecordedOf(err);
      return NextResponse.json({
        success: false, errors: [removalBusyMessage(keepRecorded, body.appId)], code: 'operation_in_progress',
        ...(keepRecorded !== undefined ? { keepRecorded } : {}),
      }, { status: 409 });
    }
    return NextResponse.json({ success: false, errors: [String(err)] }, { status: 500 });
  } finally {
    // Not cancelled (the removal failed, was refused or threw): the held jobs carry on. After a cancel, nothing.
    held.release();
  }
}

