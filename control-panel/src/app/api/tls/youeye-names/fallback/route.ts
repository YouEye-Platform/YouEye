/**
 * POST /api/tls/youeye-names/fallback {"on": true|false}
 *
 * The box certificate for the YouEye Names name: on serves the name and its
 * wildcard under the box CA and keeps the stored Names certificate; off loads
 * the stored Names certificate again. An admin session with CSRF, or the CLI
 * token (`youeye tls fallback on|off`). 409 without an active Names name.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { tlsStorage } from '@/lib/acme/storage';
import { withCaddyMutation } from '@/lib/caddy/serial';
import { NamesFallbackError, setNamesFallback } from '@/lib/youeye-names/fallback';
import { who } from '@/lib/log';

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const body = (await request.json().catch(() => null)) as { on?: unknown } | null;
  if (typeof body?.on !== 'boolean') {
    return NextResponse.json({ error: 'Send {"on": true} or {"on": false}.' }, { status: 400 });
  }
  const on = body.on;
  try {
    const state = await withCaddyMutation(() => setNamesFallback(on, 'owner', () => tlsStorage.getCert()));
    console.log(`[youeye-names/fallback] box certificate ${on ? 'on' : 'off'} for ${state.fqdn} by ${who(session.username)}`);
    return NextResponse.json({ ok: true, fallback: { on: state.on, reason: state.reason, since: state.since } });
  } catch (error) {
    if (error instanceof NamesFallbackError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error('[youeye-names/fallback] failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'The certificate could not be switched. Try again.' }, { status: 500 });
  }
}
