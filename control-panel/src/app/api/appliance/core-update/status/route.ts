import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { SpineAPIError } from '@/lib/spine/client';
import { readCoreUpdateStatus } from '@/lib/updates/core-guard';
import { nameUnsettledApp } from '@/lib/updates/unsettled-app';
import { readPostgresSystemStatus, type CoreUpdateStatusWithPostgres } from '@/lib/infrastructure/postgres-cleanup';
export const dynamic = 'force-dynamic';
export async function GET() {
  if (!(await getSession())?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    const [status, postgres] = await Promise.all([readCoreUpdateStatus().then(status => nameUnsettledApp(status)), readPostgresSystemStatus().catch(() => null)]);
    // The next System update also moves the system database to a newer PostgreSQL major: the offer says so.
    const body: CoreUpdateStatusWithPostgres = postgres?.moveDue && postgres.major ? { ...status, postgres_move: { from: postgres.major } } : status;
    return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } });
  }
  catch (error) {
    const status = error instanceof SpineAPIError ? error.statusCode : 503;
    return NextResponse.json({ error: 'System update status is unavailable. Retained work needs reconciliation.' }, { status });
  }
}
