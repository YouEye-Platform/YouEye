/**
 * YouEye Names — post-setup apply
 *
 * POST /api/tls/youeye-names/apply — switch a RUNNING platform to a saved
 * YouEye Names lease: installs the bundle's install identity, then runs the
 * full server-URL reconfigure to `<name>.<zone>` with the bundled certificate.
 * Streams reconfigure progress via Server-Sent Events.
 *
 * Body: the names bundle JSON itself (as produced by `youeye names export`),
 * or `{ "bundle": { ... } }`.
 *
 * Used by `youeye names import <bundle>` when setup is already completed, and
 * by the Settings → Network → Domain "import a saved name" flow.
 */

import { NextRequest } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { parseNamesBundle, type NamesBundle } from '@/lib/youeye-names/bundle';
import { namesBundleChangeResponse } from '@/lib/youeye-names/change-stream';

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) {
    return new Response('Unauthorized', { status: 401 });
  }
  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return new Response('Invalid CSRF token', { status: 403 });
  }

  let bundle: NamesBundle | null = null;
  try {
    bundle = parseNamesBundle(await request.json());
  } catch {
    bundle = null;
  }
  if (!bundle) {
    return new Response(JSON.stringify({ error: 'Not a valid YouEye Names bundle (expected name, identity and tls fields)' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return namesBundleChangeResponse(bundle, '[names apply]');
}
