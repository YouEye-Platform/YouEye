import { readCoreComponentJSON } from '../../../../../../shared/core-component-http';
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { readPostgresMoveReceipt, startPostgresSystemMove } from '@/lib/infrastructure/postgres-system-move';

export const dynamic = 'force-dynamic';

/**
 * The System update's `move-postgres` step (spine/internal/systemupdate/core_postgres_move.go): Spine starts the move
 * once with POST and reads how it stands with GET. Same native authority as core-component.
 */
async function nativeAccess() {
  const session = await getSession();
  return session?.isAdmin && session.authMethod === 'cli';
}

const REQUEST = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export async function GET(request: NextRequest) {
  if (!await nativeAccess()) return NextResponse.json({ error: 'Native core authority required' }, { status: 403 });
  const id = request.nextUrl.searchParams.get('request') ?? '';
  if (!REQUEST.test(id)) return NextResponse.json({ error: 'Exact core request required' }, { status: 400 });
  try {
    return NextResponse.json(await readPostgresMoveReceipt(id), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'PostgreSQL move state unavailable' }, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  if (!await nativeAccess()) return NextResponse.json({ error: 'Native core authority required' }, { status: 403 });
  const length = Number(request.headers.get('content-length'));
  if (!Number.isSafeInteger(length) || length < 1 || length > 1024) return NextResponse.json({ error: 'Bounded exact request required' }, { status: 400 });
  let id: string;
  try {
    const body = await readCoreComponentJSON(request.body, 1024) as { request_id?: unknown } | null;
    id = typeof body?.request_id === 'string' ? body.request_id : '';
  } catch {
    return NextResponse.json({ error: 'Bounded exact request required' }, { status: 400 });
  }
  if (!REQUEST.test(id)) return NextResponse.json({ error: 'Exact core request required' }, { status: 400 });
  try {
    return NextResponse.json(await startPostgresSystemMove(id), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'PostgreSQL move refused' }, { status: 409 });
  }
}
