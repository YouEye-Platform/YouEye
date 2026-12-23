import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { hostNetworkRouteError } from '@/lib/host-network/route-error';
import { spineClient } from '@/lib/spine/client';

export const dynamic = 'force-dynamic';

/** Ask Spine to scan for nearby Personal Wi-Fi networks. */
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  try {
    return NextResponse.json(await spineClient.scanHostWiFi(), { status: 200 });
  } catch (error) {
    return hostNetworkRouteError(error);
  }
}
