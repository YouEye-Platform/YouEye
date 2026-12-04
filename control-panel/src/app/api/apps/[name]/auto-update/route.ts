/**
 * An app's "Update automatically" switch: GET for its settings page and the CLI, PATCH to change it
 * (`{ autoUpdate: boolean }`; true = follow the box's switch, false = never update it automatically). Administrators
 * only.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { appAutoUpdateStatus, changeAppAutoUpdate, AutoUpdateSettingError } from '@/lib/market/app-auto-update';
import { withAppLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ name: string }> };

async function admin(): Promise<NextResponse | null> {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  return null;
}

function failure(error: unknown, what: string): NextResponse {
  if (error instanceof AutoUpdateSettingError) {
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
  }
  if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') {
    return NextResponse.json({ error: 'The app waits for the recovery of an unfinished update; recover it first', code: 'recovery_required' }, { status: 409 });
  }
  if (error instanceof Error && error.name === 'AppLifecycleBusyError') {
    return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment' }, { status: 409 });
  }
  const requestId = logOperationFailure(what, error);
  return NextResponse.json({ error: `${what} failed; the cause is in the Control Panel journal.`, request_id: requestId }, { status: 500 });
}

const APP_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export async function GET(_request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  const { name } = await params;
  if (!APP_NAME.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  try {
    return NextResponse.json(await appAutoUpdateStatus(name), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error, 'Reading the automatic update setting of an app');
  }
}

export async function PATCH(request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { name } = await params;
  if (!APP_NAME.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  try {
    // Under the app's lifecycle: an update rewriting install.json at the same time would lose the change.
    const status = await withUserOperationLockWait(() => withAppLifecycle(name, () =>
      changeAppAutoUpdate(name, { autoUpdate: (body as Record<string, unknown>).autoUpdate })));
    return NextResponse.json(status);
  } catch (error) {
    return failure(error, 'Changing the automatic update setting of an app');
  }
}
