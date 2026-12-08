/**
 * Link connections (`connects: - link: true`): made on their own, so there is nothing to approve.
 *
 * GET  /api/bridges/links?appId= — the links of an app (as consumer and as provider), or every link
 * POST /api/bridges/links { from, to, entry, on } — Turn off (its `remove:` steps run) or Turn on (its file runs)
 */

import { NextResponse } from 'next/server';
import { requireAdmin, requireAdminCsrf } from '@/lib/auth/rbac';
import { userOperationResponse } from '@/lib/http/lifecycle-busy';
import { loadLinks } from '@/lib/bridges/links';
import { LinkNotFoundError, setLinkOn, userLinkDeps } from '@/lib/bridges/link-manager';

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export async function GET(request: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const appId = new URL(request.url).searchParams.get('appId');
  if (appId !== null && !APP_ID.test(appId)) return NextResponse.json({ error: 'appId is not an app' }, { status: 400 });
  const links = await loadLinks();
  return NextResponse.json({ links: appId ? links.filter((link) => link.from === appId || link.to === appId) : links });
}

export async function POST(request: Request) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const body = await request.json().catch(() => null);
  const text = (name: string) => (typeof body?.[name] === 'string' && body[name] ? body[name] as string : null);
  const from = text('from');
  const to = text('to');
  const entry = text('entry');
  const on = body?.on;
  if (!from || !to || !entry || typeof on !== 'boolean' || !APP_ID.test(from) || !APP_ID.test(to)) {
    return NextResponse.json({ error: 'from, to, entry and on (true or false) are required' }, { status: 400 });
  }
  return userOperationResponse(on ? 'Turning a link on' : 'Turning a link off', async () => {
    try {
      const link = await setLinkOn(from, to, entry, on, userLinkDeps);
      return NextResponse.json({ ok: true, link });
    } catch (error) {
      if (error instanceof LinkNotFoundError) return NextResponse.json({ error: error.message }, { status: 404 });
      throw error;
    }
  });
}
