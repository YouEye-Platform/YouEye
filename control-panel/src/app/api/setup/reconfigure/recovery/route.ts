/**
 * A server address change left unfinished (lib/reconfigure/recovery.ts).
 *
 * GET  /api/setup/reconfigure/recovery: is one left, and what the box is doing about it (Settings → Network's banner).
 * POST /api/setup/reconfigure/recovery: try now (the banner's Retry). Answers 202 at once; the attempt runs on, and a
 *      change run to its end restarts the Control Panel. GET shows how it went.
 *
 * Admins only; POST needs the CSRF token.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { attemptRenameRecovery, renameRecoveryStatus } from '@/lib/reconfigure/recovery';

export const dynamic = 'force-dynamic';

export async function GET() {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  return NextResponse.json(await renameRecoveryStatus(), { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const status = await renameRecoveryStatus();
  if (!status.pending && !status.unfinished) return NextResponse.json(status);
  // Failures are kept in the status (lastError) and tried again after the back-off.
  void attemptRenameRecovery(undefined, { byOwner: true }).catch(() => undefined);
  return NextResponse.json({ ...(await renameRecoveryStatus()), running: true }, { status: 202 });
}
