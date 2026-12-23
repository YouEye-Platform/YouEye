/**
 * Service Restart API
 *
 * POST /api/health/services/{slug}/restart — restarts the named container.
 * Not allowed for Spine (self-manages).
 * Requires admin session + CSRF.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { updateInstanceState, getInstanceState } from '@/lib/incus/server';

const SLUG_TO_CONTAINER: Record<string, string> = {
  pihole: 'youeye-pihole',
  caddy: 'youeye-caddy',
  postgres: 'youeye-postgres',
  pointer: 'youeye-pointer',
};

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
  // Spine waits for installs, updates and backups to finish. Send the
  // response before this process exits.
  if (slug === 'control-panel') {
    try {
      const { spineClient } = await import('@/lib/spine/client');
      await spineClient.restartControl(5);
      return NextResponse.json({ success: true, status: 'scheduled' });
    } catch {
      return NextResponse.json({ error: 'Could not schedule the Control Panel restart. Check that Spine is running.' }, { status: 503 });
    }
  }
  const container = Object.hasOwn(SLUG_TO_CONTAINER, slug) ? SLUG_TO_CONTAINER[slug] : undefined;
  if (!container) {
    return NextResponse.json(
      { error: slug === 'spine' ? 'Spine self-manages — cannot restart via UI' : 'Unknown service' },
      { status: 400 }
    );
  }

  try {
    // Check current state
    const stateRes = await getInstanceState(container);
    const state = stateRes.metadata as { status: string } | undefined;
    const isStopped = state?.status !== 'Running';

    if (isStopped) {
      // Start it
      await updateInstanceState(container, 'start');
    } else {
      // Restart
      await updateInstanceState(container, 'restart');
    }

    // Incus has finished the start or restart: verify it's running
    const afterRes = await getInstanceState(container);
    const afterState = afterRes.metadata as { status: string } | undefined;

    return NextResponse.json({
      success: true,
      status: afterState?.status === 'Running' ? 'running' : 'starting',
      message: `${slug} ${isStopped ? 'started' : 'restarted'} successfully`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Restart failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
