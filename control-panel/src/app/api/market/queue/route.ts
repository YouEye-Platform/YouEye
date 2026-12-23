/**
 * The app queue (`app-queue.ts`), for the screens: what runs, what waits and in which order, and what ended in the last
 * hour (so a page opened later shows how its job ended).
 *
 * GET /api/market/queue → { jobs: [...], blockedBy: 'backup' | 'system' | 'starting' | 'address' | null }. Administrators only. No request a
 * job keeps (the values typed for an install) is ever part of it.
 */
import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { appQueueBlockedBy, listAppJobs } from '@/lib/market/app-queue';

export const dynamic = 'force-dynamic';

const ENDED_SHOWN_MS = 60 * 60_000;

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  try {
    return NextResponse.json({ jobs: listAppJobs({ endedSinceMs: ENDED_SHOWN_MS }), blockedBy: appQueueBlockedBy() },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[app-queue] The queue could not be read:', error);
    return NextResponse.json({ error: 'The queue is unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
