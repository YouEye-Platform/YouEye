import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { hostNetworkRouteError } from '@/lib/host-network/route-error';
import { spineClient } from '@/lib/spine/client';

export const dynamic = 'force-dynamic';

/** Go back to the previous network setting now. Spine answers 409 `nothing_pending` when no change waits. */
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  try {
    return NextResponse.json(await spineClient.undoHostNetworkChange(), { status: 202 });
  } catch (error) {
    return hostNetworkRouteError(error);
  }
}
