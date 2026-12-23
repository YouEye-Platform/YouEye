/**
 * Change the sign-in the owner chose for an app (`credentials[].choose` with `change: restart`): PUT
 * `{ id, username?, password? }`. The new values are written, what uses them is rendered again and the app restarts;
 * an entry whose password is the app's API key also wires its connections again. Administrators only. The current
 * values are read with `GET /api/market/credentials?app=`; nothing here answers a value.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { isCredentialId } from '@/lib/market/app-format/sign-in';
import { InputSettingsError } from '@/lib/market/app-inputs-settings';
import { changeAppSignIn } from '@/lib/market/app-sign-in-settings';
import { withAppLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { withAppNetworkOperationLock } from '@/lib/incus/app-network-ipam';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ name: string }> };

const APP_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

function failure(error: unknown): NextResponse {
  if (error instanceof InputSettingsError) {
    if (error.status >= 500) logOperationFailure('Changing the sign-in of an app', error);
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
  }
  if (error instanceof Error && /^(?:AppLifecycleBusyError|AppNetworkLockBusyError)$/.test(error.name)) {
    return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment', code: 'app-busy' }, { status: 409 });
  }
  // An unfinished update holds the app: nothing ran, and its recovery comes first.
  if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') {
    return NextResponse.json({ error: error.message, code: 'recovery_required' }, { status: 409 });
  }
  // Messages name the entry, a template or a container, never a value: values are not part of any error.
  logOperationFailure('Changing the sign-in of an app', error);
  return NextResponse.json({ error: 'The new sign-in could not be applied', code: 'sign-in-apply-failed' }, { status: 500 });
}

export async function PUT(request: NextRequest, { params }: Params) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { name } = await params;
  if (!APP_NAME.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  const body = await request.json().catch(() => null) as { id?: unknown; username?: unknown; password?: unknown } | null;
  const text = (value: unknown) => value === undefined || (typeof value === 'string' && value.length <= 1024);
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.id !== 'string' || !isCredentialId(body.id)
    || !text(body.username) || !text(body.password)) {
    return NextResponse.json({ error: 'Invalid request: send { id, username?, password? }', code: 'sign-in-invalid' }, { status: 400 });
  }
  const change = {
    id: body.id,
    ...(body.username !== undefined && body.username !== '' ? { username: body.username as string } : {}),
    ...(body.password !== undefined && body.password !== '' ? { password: body.password as string } : {}),
  };
  try {
    // The app's lifecycle, then its network lock, as a change of its values takes them: the change restarts the app's
    // containers, which nothing that repairs or rewires its network may do at the same time.
    const result = await withUserOperationLockWait(() => withAppLifecycle(name,
      () => withAppNetworkOperationLock(name, 'sign-in', () => changeAppSignIn(name, change))));
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error);
  }
}
