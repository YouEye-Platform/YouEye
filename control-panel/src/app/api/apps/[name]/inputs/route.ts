/**
 * The values the owner typed for an app (manifest `inputs:`): GET for Settings and the CLI (a secret input's value is
 * never sent, only whether it is set), PUT `{ inputs: { <name>: <value> | null } }` to change them (null or '' clears
 * an optional one). A change renders the app's env, command and files again and restarts it. Administrators only.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { readInputValues, InputValueError } from '@/lib/market/app-format/inputs';
import { appInputStatus, changeAppInputs, InputSettingsError } from '@/lib/market/app-inputs-settings';
import { withAppLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { withAppNetworkOperationLock } from '@/lib/incus/app-network-ipam';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ name: string }> };

const APP_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

async function admin(): Promise<NextResponse | null> {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  return null;
}

function failure(error: unknown, what: string): NextResponse {
  if (error instanceof InputSettingsError) {
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
  }
  if (error instanceof InputValueError) return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
  if (error instanceof Error && /^(?:AppLifecycleBusyError|AppNetworkLockBusyError)$/.test(error.name)) {
    return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment', code: 'app-busy' }, { status: 409 });
  }
  // An unfinished update holds the app: nothing ran, and its recovery comes first.
  if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') {
    return NextResponse.json({ error: error.message, code: 'recovery_required' }, { status: 409 });
  }
  // The message may name a template or a container, never a value: values are not part of any error.
  logOperationFailure(what, error);
  return NextResponse.json({ error: error instanceof Error ? error.message : what, code: 'input-apply-failed' }, { status: 500 });
}

export async function GET(_request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  const { name } = await params;
  if (!APP_NAME.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  try {
    return NextResponse.json(await appInputStatus(name), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error, 'Reading the values of an app');
  }
}

export async function PUT(request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { name } = await params;
  if (!APP_NAME.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  const body = await request.json().catch(() => null) as { inputs?: unknown } | null;
  if (!body || typeof body !== 'object' || Array.isArray(body) || !body.inputs || typeof body.inputs !== 'object') {
    return NextResponse.json({ error: 'Invalid request: send { inputs: { <name>: <value> | null } }', code: 'input-invalid' }, { status: 400 });
  }
  let values: Record<string, string | null>;
  try {
    values = readInputValues(body.inputs, { allowNull: true });
  } catch (error) {
    return failure(error, 'Changing the values of an app');
  }
  try {
    // The app's lifecycle, then its network lock, as a credential change takes them: the change restarts the app's
    // containers, which nothing that repairs or rewires its network may do at the same time.
    const result = await withUserOperationLockWait(() => withAppLifecycle(name,
      () => withAppNetworkOperationLock(name, 'inputs', () => changeAppInputs(name, values))));
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error, 'Changing the values of an app');
  }
}
