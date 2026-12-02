/**
 * Every port the box's apps hold on its address: Settings → Network ("Open ports") and the install dialog (which
 * port another app already uses). Administrators only.
 */

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { boxOpenPorts } from '@/lib/market/app-ports';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await boxOpenPorts(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logOperationFailure('Reading the open ports of the box', error);
    return NextResponse.json({ error: 'The open ports could not be read' }, { status: 500 });
  }
}
