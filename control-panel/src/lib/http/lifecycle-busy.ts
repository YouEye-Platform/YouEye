/**
 * One answer for "another operation holds this app": user-facing routes run their work inside
 * withUserOperationLockWait (each lifecycle and network lock waits up to 30 s), and a lock still busy after that
 * becomes 409 "Another operation is in progress", never a 500.
 */
import { NextResponse } from 'next/server';
import { AppLifecycleBusyError } from '@/lib/market/update-admission';
import { AppNetworkLockBusyError } from '@/lib/incus/app-network-ipam';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

export function isLifecycleBusy(error: unknown): boolean {
  return error instanceof AppLifecycleBusyError || error instanceof AppNetworkLockBusyError
    || (error instanceof Error && /executor lock is busy|AppLifecycleBusyError|AppNetworkLockBusyError/.test(`${error.name} ${error.message}`));
}

/** 409 while another operation holds the app; 503 while YouEye ID does not answer (both: try again in a moment). */
export function lifecycleBusyResponse(error: unknown): NextResponse | null {
  if (!isLifecycleBusy(error)) return identityUnavailableResponse(error);
  return NextResponse.json({
    error: 'Another operation is in progress on this app. Try again in a moment.', code: 'operation_in_progress',
  }, { status: 409 });
}

/**
 * The busy answer to a removal: a keep-data request says whether its keep was recorded before it waited
 * (`keepRecorded`; undefined for a delete-data request). Recorded, a removal of the app already running keeps the
 * data it has not deleted yet, and the reconcile pass or the next `youeye app remove` finishes it keeping the data.
 */
export function removalBusyMessage(keepRecorded: boolean | undefined): string {
  if (keepRecorded === true) {
    return 'Another operation on this app is in progress, so this removal did not start. Your choice to keep the data '
      + 'is recorded: a removal of this app that is already running keeps the data it has not deleted yet. Run the '
      + 'removal again in a moment to finish it.';
  }
  if (keepRecorded === false) {
    return 'Another operation on this app is in progress, so this removal did not start, and your choice to keep the '
      + 'data could not be recorded. Try again in a moment.';
  }
  return 'Another operation on this app is in progress; try again in a moment.';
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
 * A request refused where it takes the platform lifecycle (`holdPlatformLifecycle`, `withPlatformLifecycle`): busy
 * after the user wait is 409 `operation_in_progress`; a System update, its recovery or an independent copy that owns
 * the platform is 409 with its own reason (the admission error's message names no secret); YouEye ID not answering is
 * 503 (lifecycleBusyResponse). Anything else: null.
 */
export function lifecycleRefusalResponse(error: unknown): NextResponse | null {
  const busy = lifecycleBusyResponse(error);
  if (busy) return busy;
  if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : 'recovery_required';
    return NextResponse.json({ error: error.message, code }, { status: 409 });
  }
  return null;
}
