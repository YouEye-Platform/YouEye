/**
 * An app's home network switch and USB devices: GET for its page and settings, POST to change them
 * (`{ joinHomeNetwork?: boolean, usb?: { <slot>: <choice value> | null } }`). Administrators only.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { appDeviceStatus, changeAppDevices, DeviceSettingsError } from '@/lib/market/app-device-settings';
import { HomeNetworkUnavailableError } from '@/lib/market/home-network';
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
  // `code`: the screen says it in the owner's language; `error` is for the CLI.
  if (error instanceof DeviceSettingsError) {
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
  }
  if (error instanceof HomeNetworkUnavailableError) return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
  if (error instanceof Error && error.name === 'AppLifecycleBusyError') {
    return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment' }, { status: 409 });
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
    return NextResponse.json(await appDeviceStatus(name), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error, 'Reading the devices of an app');
  }
}

export async function POST(request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { name } = await params;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  try {
    const status = await withUserOperationLockWait(() => withAppLifecycle(name, () => changeAppDevices(name, {
      joinHomeNetwork: (body as Record<string, unknown>).joinHomeNetwork,
      usb: (body as Record<string, unknown>).usb,
    })));
    return NextResponse.json(status);
  } catch (error) {
    return failure(error, 'Changing the devices of an app');
  }
}
