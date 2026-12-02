/**
 * An app's host ports: GET for its Ports section and `youeye app ports`, PUT to change one
 * (`{ action: 'open', name, host? }`, `{ action: 'close', name }`,
 * `{ action: 'add', container, protocol, containerPort, host, name? }`). Administrators only; applied at once.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { appPortsStatus, changeAppPorts, parsePortChange, PortSettingsError } from '@/lib/market/app-ports';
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
  // `code` (and `holder` for a taken port): the screen says it in the owner's language; `error` is for the CLI.
  if (error instanceof PortSettingsError) {
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}),
      ...(error.holder ? { holder: error.holder } : {}) }, { status: error.status });
  }
  if (error instanceof Error && error.name === 'AppLifecycleBusyError') {
    return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment', code: 'busy' }, { status: 409 });
  }
  logOperationFailure(what, error);
  return NextResponse.json({ error: error instanceof Error ? error.message : what }, { status: 500 });
}

export async function GET(_request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  const { name } = await params;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  try {
    return NextResponse.json(await appPortsStatus(name), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error, 'Reading the ports of an app');
  }
}

export async function PUT(request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { name } = await params;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  try {
    const change = parsePortChange(await request.json().catch(() => null));
    const status = await withUserOperationLockWait(() => withAppLifecycle(name, () => changeAppPorts(name, change)));
    return NextResponse.json(status);
  } catch (error) {
    return failure(error, 'Changing the ports of an app');
  }
}
