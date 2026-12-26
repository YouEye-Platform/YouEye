/**
 * One answer for "another operation holds this app": user-facing routes run their work inside
 * withUserOperationLockWait (each lifecycle and network lock waits up to 30 s), and a lock still busy after that
 * becomes 409 "Another operation is in progress", never a 500.
 */
import { NextResponse } from 'next/server';
import { AppLifecycleBusyError } from '@/lib/market/update-admission';
import { AppNetworkLockBusyError } from '@/lib/incus/app-network-ipam';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { isAppQueueStopped, laneHolderText } from '@/lib/market/app-queue';
import { isConnectionTargetStopped } from '@/lib/bridges/target-stopped';

/** The app queue's running job, named (`laneHolderText`); null when it runs none, or for another app than `appId`. */
function laneHolder(appId?: string): string | null {
  try { return laneHolderText(appId); } catch { return null; }
}

/**
 * The busy answer's first words: the install or update the app queue runs now, when there is one ("The update of
 * Immich is running"), not "this app", which was often wrong (the holder was another app's update).
 */
export function busyText(appId?: string): string {
  const holder = laneHolder(appId);
  if (holder) return `${holder}; try again when it finishes.`;
  return `${otherOperation(appId)}. Try again in a moment.`;
}

/** Something holds it that is not known to be this app's own; the queue's running job is named, as it may be that. */
function otherOperation(appId?: string): string {
  const running = appId ? laneHolder() : null;
  return `Another operation is in progress${running ? ` (${running.charAt(0).toLowerCase()}${running.slice(1)})` : ''}`;
}

export function isLifecycleBusy(error: unknown): boolean {
  return error instanceof AppLifecycleBusyError || error instanceof AppNetworkLockBusyError
    || (error instanceof Error && /executor lock is busy|AppLifecycleBusyError|AppNetworkLockBusyError/.test(`${error.name} ${error.message}`));
}

/** 409 while another operation holds the app; 503 while YouEye ID does not answer (both: try again in a moment). */
export function lifecycleBusyResponse(error: unknown, appId?: string): NextResponse | null {
  // A connection that needs its stopped target running now: the person starts it, then connects.
  if (isConnectionTargetStopped(error)) return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
  if (!isLifecycleBusy(error)) return identityUnavailableResponse(error);
  return NextResponse.json({ error: busyText(appId), code: 'operation_in_progress' }, { status: 409 });
}

/**
 * The busy answer to a removal: a keep-data request says whether its keep was recorded before it waited
 * (`keepRecorded`; undefined for a delete-data request). Recorded, a removal of the app already running keeps the
 * data it has not deleted yet, and the reconcile pass or the next `youeye app remove` finishes it keeping the data.
 */
export function removalBusyMessage(keepRecorded: boolean | undefined, appId?: string): string {
  // The app's own install or update in the queue holds it: named.
  const holder = laneHolder(appId);
  if (holder && appId) {
    if (keepRecorded === true) {
      return `${holder}, so this removal did not start. Your choice to keep the data is recorded. Run the removal again `
        + 'when it finishes.';
    }
    if (keepRecorded === false) {
      return `${holder}, so this removal did not start, and your choice to keep the data could not be recorded. Try `
        + 'again when it finishes.';
    }
    return `${holder}; try again when it finishes.`;
  }
  // Installs and removals of apps take turns, so it is often another app's.
  const other = otherOperation(appId);
  if (keepRecorded === true) {
    return `${other}, so this removal did not start. Your choice to keep the data `
      + 'is recorded: a removal of this app that is already running keeps the data it has not deleted yet. Run the '
      + 'removal again in a moment to finish it.';
  }
  if (keepRecorded === false) {
    return `${other}, so this removal did not start, and your choice to keep the `
      + 'data could not be recorded. Try again in a moment.';
  }
  return `${other}. Try again in a moment.`;
}

/**
 * Run a user-facing route's work as a user operation: lifecycle and network locks wait up to 30 s; a lock still busy
 * becomes 409, YouEye ID not answering 503 (lib/identity/unavailable.ts); any other failure is logged with its cause
 * and answered with a plain 500 (never the raw error).
 */
export async function userOperationResponse(label: string, work: () => Promise<NextResponse>): Promise<NextResponse> {
  const { withUserOperationLockWait } = await import('@/lib/market/update-admission');
  const { logOperationFailure } = await import('@/lib/market/install-tracker');
  try {
    return await withUserOperationLockWait(work);
  } catch (error) {
    const rid = logOperationFailure(label, error);
    return lifecycleBusyResponse(error)
      ?? NextResponse.json({ error: `${label} failed; the cause is in the Control Panel log.`, request_id: rid }, { status: 500 });
  }
}

/**
 * 503 with the reason while the app queue is stopped (the Control Panel's start gave up before it could run any
 * install or update); null for anything else.
 */
export function queueStoppedResponse(error: unknown): NextResponse | null {
  if (!isAppQueueStopped(error)) return null;
  return NextResponse.json({ error: error.message, code: error.code }, { status: 503 });
}

/**
 * A request refused where it takes the platform lifecycle (`holdPlatformLifecycle`, `withPlatformLifecycle`): busy
 * after the user wait is 409 `operation_in_progress`; a System update, its recovery or an independent copy that owns
 * the platform is 409 with its own reason (the admission error's message names no secret); a box still starting (or a
 * part of it stopped) or an unfinished server address change is 409 with its code; YouEye ID not answering is 503 (lifecycleBusyResponse).
 * Anything else: null.
 */
export function lifecycleRefusalResponse(error: unknown): NextResponse | null {
  const busy = lifecycleBusyResponse(error);
  if (busy) return busy;
  // A box still starting, a server address change left unfinished (lib/health/box-ready.ts,
  // lib/reconfigure/recovery.ts), one its apps refused before it moved anything, or one refused while a Control Panel
  // restart is owed (lib/reconfigure/index.ts): the message says what the box does and when to try again.
  const code = error instanceof Error && 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code === 'box_starting' || code === 'box_part_stopped' || code === 'names_unreachable' || code === 'rename_restore_pending' || code === 'rename_unfinished' || code === 'rename_running'
    || code === 'rename_apps_refused' || code === 'restart_owed') {
    // The parts a wait ended on (still starting, or stopped), for Settings to name.
    const parts = (error as { parts?: unknown; waitingFor?: unknown }).parts ?? (error as { waitingFor?: unknown }).waitingFor;
    return NextResponse.json({ error: (error as Error).message, code, ...(Array.isArray(parts) && parts.length ? { parts } : {}) }, { status: 409 });
  }
  if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : 'recovery_required';
    return NextResponse.json({ error: error.message, code }, { status: 409 });
  }
  return null;
}
