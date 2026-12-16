import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { hostNetworkRouteError } from '@/lib/host-network/route-error';
import { spineClient } from '@/lib/spine/client';

export const dynamic = 'force-dynamic';

/** Keep the new network setting that waits for it. Spine answers 409 `nothing_pending` when no change waits. */
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  try {
    return NextResponse.json(await spineClient.keepHostNetworkChange(), { status: 200 });
  } catch (error) {
    return hostNetworkRouteError(error);
  }
}
