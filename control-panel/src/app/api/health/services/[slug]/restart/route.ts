/**
 * Service Restart API
 *
 * POST /api/health/services/{slug}/restart — restarts one of YouEye's own parts (lib/containers/restart.ts), or starts
 * it when it is stopped. 409 while an install, an update, a backup or a System update runs.
 * Not for Spine, youeye-api and youeye-drive: they restart themselves, or Spine does it.
 * Requires admin session + CSRF.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { restartPart, restartablePart } from '@/lib/containers/restart';
import { lifecycleRefusalResponse } from '@/lib/http/lifecycle-busy';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const session = await getSession();
  if (!session?.isAdmin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }

  const { slug } = await params;
  const part = restartablePart(slug);
  if (!part) {
    return NextResponse.json(
      { error: slug === 'spine' ? 'Spine self-manages — cannot restart via UI' : 'Unknown service' },
      { status: 400 }
    );
  }

  try {
    const { status, started } = await restartPart(part);
    return NextResponse.json({ success: true, status, ...(status === 'scheduled' ? {} : { message: `${slug} ${started ? 'started' : 'restarted'} successfully` }) });
  } catch (error) {
    const refused = lifecycleRefusalResponse(error);
    if (refused) return refused;
    console.error(`[health] restart of ${slug} failed:`, error);
    if (slug === 'control-panel') {
      return NextResponse.json({ error: 'Could not schedule the Control Panel restart. Check that Spine is running.' }, { status: 503 });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Restart failed' }, { status: 500 });
  }
}
