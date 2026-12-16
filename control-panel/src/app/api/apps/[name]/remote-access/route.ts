/**
 * An away-from-home app's section (Tailscale, NetBird, Pangolin): GET its switches, the values to enter in the
 * service's dashboard and its state now (the status command runs then: "Check again" is a GET); PUT to change a switch
 * (`{ homeNetwork?: boolean, exitNode?: boolean }`, rendered and the app restarted). Administrators only.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { changeRemoteAccess, remoteAccessView, RemoteAccessError } from '@/lib/market/remote-access';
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
  // `code`: the screen says it in the owner's language; `error` is for the CLI.
  if (error instanceof RemoteAccessError) {
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
  }
  if (error instanceof Error && error.name === 'AppLifecycleBusyError') {
    return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment', code: 'busy' }, { status: 409 });
  }
  const requestId = logOperationFailure(what, error);
  return NextResponse.json({ error: `${what} failed; the cause is in the Control Panel log.`, request_id: requestId }, { status: 500 });
}

export async function GET(_request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  const { name } = await params;
  if (!APP_NAME.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  try {
    return NextResponse.json(await remoteAccessView(name), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error, 'Reading the away-from-home settings of an app');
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
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request', code: 'remote-access-invalid' }, { status: 400 });
  }
  const { homeNetwork, exitNode } = body as Record<string, unknown>;
  try {
    const view = await withUserOperationLockWait(() => withAppLifecycle(name, () =>
      withAppNetworkOperationLock(name, 'home-network', () => changeRemoteAccess(name, { homeNetwork, exitNode }))));
    return NextResponse.json(view);
  } catch (error) {
    return failure(error, 'Changing the away-from-home settings of an app');
  }
}
