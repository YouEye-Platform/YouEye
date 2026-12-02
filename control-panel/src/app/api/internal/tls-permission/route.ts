/**
 * GET /api/internal/tls-permission?domain=<name>
 *
 * The on-demand certificate permission a 0.6.21 development build wrote; every release asks
 * `/api/setup/config` now (`lib/caddy/tls-permission.ts`), and the start-up code writes that back. Kept for a
 * box that still asks here until then. The same answer (`answerTlsPermission`); a request that came through one of
 * Caddy's routes (the client sent X-Forwarded-For, as the launcher saw it: Next adds its own to every request) gets 404.
 */
import { NextRequest, NextResponse } from 'next/server';
import { cameThroughProxy } from '@/lib/auth/peer';
import { answerTlsPermission } from '@/lib/caddy/tls-permission-answer';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (cameThroughProxy(request.headers)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  return answerTlsPermission(request);
}
