/**
 * Cancel a job of the app queue: DELETE /api/market/queue/<job id>. A waiting job never starts; a running install
 * stops as Cancel on its page stops it; a running update can't be cancelled (it rolls back on its own when it fails).
 * Administrators only, with the CSRF token.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken } from '@/lib/auth/session';
import { cancelAppJob, getAppJob } from '@/lib/market/app-queue';

export const dynamic = 'force-dynamic';

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') || ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { id } = await params;
  if (!/^job-[a-z0-9]{1,16}-[a-f0-9]{8}$/.test(id)) return NextResponse.json({ error: 'Invalid job id' }, { status: 400 });
  const job = getAppJob(id);
  const outcome = cancelAppJob(id, `Cancelled by ${auth.session.username} before it started`);
  switch (outcome) {
    case 'cancelled':
      return NextResponse.json({ status: 'cancelled', job: getAppJob(id) });
    case 'cancelling':
      return NextResponse.json({ status: 'cancelling', job: getAppJob(id) }, { status: 202 });
    case 'not-cancellable':
      return NextResponse.json({
        error: job?.kind === 'update'
          ? 'A running update can\'t be cancelled: it finishes, or rolls back on its own if it fails.'
          : 'This job can\'t be cancelled now.',
        code: 'not-cancellable',
      }, { status: 409 });
    case 'ended':
      return NextResponse.json({ error: 'The job has already ended', code: 'ended', job }, { status: 409 });
    default:
      return NextResponse.json({ error: 'No such job in the queue' }, { status: 404 });
  }
}
