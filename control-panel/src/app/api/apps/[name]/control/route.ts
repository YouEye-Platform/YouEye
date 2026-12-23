/**
 * App Control API
 *
 * Persists user app desired state and starts/stops all app-owned containers.
 * Shared platform services are intentionally not controlled here.
 *
 * A start or a stop holds the app's own install or update that waits in the app queue while it runs, and cancels it
 * once it worked, saying so (`cancelledJobs`): the owner chose what the app does now. One that failed lets it go on.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { controlInstalledApp, type AppPowerAction } from '@/lib/apps/lifecycle';
import { withUserOperationLockWait } from '@/lib/market/update-admission';
import { logOperationFailure } from '@/lib/market/install-tracker';
import type { AppControlRequest } from '@/types/apps';
import { holdAppJobs } from '@/lib/market/app-queue';
import type { HouseholdPlaceRefusedError } from '@/lib/market/household-folders';
import { busyText, isLifecycleBusy } from '@/lib/http/lifecycle-busy';

const ACTIONS = new Set<AppPowerAction>(['start', 'stop', 'restart', 'status']);

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ name: string }> },
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!session.isAdmin) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const csrfToken = request.headers.get('X-CSRF-Token');
    if (!(await verifyCSRFToken(csrfToken ?? ''))) {
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    }

    const { name } = await params;
    const body: AppControlRequest = await request.json().catch(() => ({ action: 'status' }));
    const action = body.action as AppPowerAction;
    if (!ACTIONS.has(action)) {
      return NextResponse.json({ error: `Invalid action: ${body.action}` }, { status: 400 });
    }

    // While the app is started or stopped, its own install or update that waits in the queue keeps its place but
    // does not start; once that worked it is cancelled: the owner chose the app's state now (a bundle with it waits on).
    // A refused or failed action lets it carry on.
    const held = (action === 'start' || action === 'stop') && /^[a-z0-9][a-z0-9-]{0,62}$/.test(name)
      ? holdAppJobs(name, { bundles: false }) : null;
    let result: Awaited<ReturnType<typeof controlInstalledApp>>;
    try {
      result = await withUserOperationLockWait(() => controlInstalledApp(
        name,
        action,
        session.username || session.authMethod || 'admin',
        { force: body.force === true },
      ));
    } catch (error) {
      held?.release();
      throw error;
    }

    let cancelled: { cancelledJobs: Array<{ id: string; kind: string; name: string }>; notice: string } | Record<string, never> = {};
    if (held && !result.success) held.release();
    if (held && result.success) {
      const jobs = held.cancel(`Cancelled: the app was ${action === 'stop' ? 'stopped' : 'started'} before its turn`);
      if (jobs.length) {
        cancelled = {
          cancelledJobs: jobs.map((job) => ({ id: job.id, kind: job.kind, name: job.name })),
          notice: `Cancelled what waited in the queue for it: ${jobs.map((job) => `the ${job.kind} of ${job.name}`).join(', ')}.`,
        };
      }
    }

    return NextResponse.json({ ...result, ...cancelled }, { status: result.success ? 200 : 207 });
  } catch (error) {
    // A household folder's place is a link or a file: Settings says which, in the reader's language.
    if (error instanceof Error && error.name === 'HouseholdPlaceRefusedError') {
      const { emptyHouseholdRecord, readHouseholdRecord, refusedPlaceView } = await import('@/lib/market/household-folders');
      const record = await readHouseholdRecord().catch(() => emptyHouseholdRecord());
      return NextResponse.json({ error: error.message, code: 'folder-place',
        refusedPlace: refusedPlaceView((error as HouseholdPlaceRefusedError).refused, record) }, { status: 409 });
    }
    const busy = isLifecycleBusy(error);
    const name = await params.then((value) => value.name, () => undefined);
    const message = busy ? busyText(name) : error instanceof Error ? error.message : String(error);
    const status = message.startsWith('Unknown installed app') ? 404 : busy ? 409 : 500;
    logOperationFailure('App control', error);
    return NextResponse.json({ error: message, ...(busy ? { code: 'operation_in_progress' } : {}) }, { status });
  }
}
