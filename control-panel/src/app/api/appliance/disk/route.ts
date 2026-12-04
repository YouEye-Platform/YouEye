import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { SpineAPIError, spineClient } from '@/lib/spine/client';

export const dynamic = 'force-dynamic';

/**
 * The pool's and the disks' health, as Spine read it last. 404 when Spine is older than the disk health (the card
 * then says it is not available), 503 before Spine's first read.
 */
export async function GET() {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await spineClient.diskHealth());
  } catch (error) {
    if (error instanceof SpineAPIError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
    console.error('[disk-health] Spine request failed:', error);
    return NextResponse.json({ error: 'Disk health is unavailable.' }, { status: 503 });
  }
}
