/**
 * POST `{ generate: "<name>" }`: generate a secret the installed version of the app declares and the box has no value
 * for (`youeye app secret generate <app> <name> --yes`), when an update stopped on it. Refuses a secret that has a
 * value or cannot be read, and a name the installed version does not declare; the value is never sent. The app is not
 * restarted: its next update renders it. Administrators only.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { AppSecretGenerateError, generateAppSecret } from '@/lib/market/app-secret-generate';
import { withAppLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ name: string }> };

const APP_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export async function POST(request: NextRequest, { params }: Params) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { name } = await params;
  if (!APP_NAME.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  const body = await request.json().catch(() => null) as { generate?: unknown } | null;
  if (!body || typeof body !== 'object' || typeof body.generate !== 'string') {
    return NextResponse.json({ error: 'Invalid request: send { generate: "<secret name>" }', code: 'secret-invalid' }, { status: 400 });
  }
  const secret = body.generate;
  try {
    // Under the app's lifecycle, as an update takes it: never while an update of the app runs or waits for recovery.
    const result = await withUserOperationLockWait(() => withAppLifecycle(name, () => generateAppSecret(name, secret)));
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AppSecretGenerateError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof Error && error.name === 'AppLifecycleBusyError') {
      return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment', code: 'app-busy' }, { status: 409 });
    }
    if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') {
      return NextResponse.json({ error: error.message, code: 'recovery_required' }, { status: 409 });
    }
    // The installed copy of the app's manifest could not be read or checked (frozen-manifest-unavailable, …).
    if (error instanceof Error && error.name === 'AppUpdatePreflightError') {
      const code = 'code' in error && typeof error.code === 'string' ? error.code : 'secret-generate-failed';
      return NextResponse.json({ error: error.message, code }, { status: 409 });
    }
    logOperationFailure('Generating an app secret', error);
    return NextResponse.json({ error: 'The secret could not be generated', code: 'secret-generate-failed' }, { status: 500 });
  }
}
