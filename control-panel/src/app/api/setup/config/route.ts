/**
 * Setup Config API
 * 
 * GET /api/setup/config - Read youeye.yaml config from Spine (without an admin session: the public fields only)
 * GET /api/setup/config?domain=<name> - over the container network, not through a Caddy route: Caddy's on-demand
 *   certificate permission (`lib/caddy/tls-permission.ts`), 200 only for the box's own names. Every release has
 *   Caddy ask here, so a box recovered from an update to an earlier release keeps its certificates.
 * PUT /api/setup/config - Write youeye.yaml config to Spine
 * PATCH /api/setup/config - Partially update youeye.yaml config
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { withPlatformLifecycle } from '@/lib/market/update-admission';
import { withReadySetupWork } from '@/lib/setup/readiness';
import { verifyCSRFToken } from '@/lib/auth';
import { settingsService } from '@/lib/settings';
import { publicSetupConfig } from '@/lib/setup/public-config';
import { answerTlsPermission, isTlsPermissionAsk } from '@/lib/caddy/tls-permission-answer';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (isTlsPermissionAsk(request)) return answerTlsPermission(request);
  // Public: the sign-in page, the proxy and the setup-complete hand-off read it without a session. They get only the
  // fields they need (`publicSetupConfig`); the whole youeye.yaml needs an admin session (setup's own included).
  try {
    const [config, session] = await Promise.all([settingsService.getRaw(), getSession().catch(() => null)]);
    return NextResponse.json(session?.isAdmin ? config : publicSetupConfig(config), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Setup configuration is unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

export async function PUT(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }

  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  try {
    const body = await request.json();
    // BUG-003 fix: use patchConfig instead of setConfig to preserve other fields
    await (session.authMethod === 'setup' ? withReadySetupWork : withPlatformLifecycle)(() => settingsService.setRaw(body));
    const result = await settingsService.getRaw();
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to save config' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }

  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  try {
    const body = await request.json();
    await (session.authMethod === 'setup' ? withReadySetupWork : withPlatformLifecycle)(() => settingsService.setRaw(body));
    const result = await settingsService.getRaw();
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to update config' },
      { status: 500 }
    );
  }
}
