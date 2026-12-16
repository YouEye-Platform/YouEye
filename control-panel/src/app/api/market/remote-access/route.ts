/**
 * Settings → Network → Away from home: the installed away-from-home apps (Tailscale, NetBird, Pangolin) with their
 * state now. Administrators only.
 */

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { remoteAccessApps } from '@/lib/market/remote-access';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    return NextResponse.json({ apps: await remoteAccessApps() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const requestId = logOperationFailure('Listing the away-from-home apps', error);
    return NextResponse.json({ error: 'Listing the away-from-home apps failed; the cause is in the Control Panel log.', request_id: requestId }, { status: 500 });
  }
}
