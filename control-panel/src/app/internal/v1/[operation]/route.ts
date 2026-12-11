import { NextRequest, NextResponse } from 'next/server';
import { internalCallAllowed, serveIdentityOperation } from '@/lib/identity/internal-api';
import '@/lib/identity/operations';

export const dynamic = 'force-dynamic';

/** YouEye ID's internal API (lib/identity/internal-api.ts): the Control Panel's calls, nobody else's. */
export async function POST(request: NextRequest, context: { params: Promise<{ operation: string }> }) {
  const allowed = await internalCallAllowed(request.headers);
  if (allowed === 'unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (allowed === 'forbidden') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { operation } = await context.params;
  const answer = await serveIdentityOperation(operation, await request.text());
  return NextResponse.json(answer.body, { status: answer.status, headers: { 'Cache-Control': 'no-store' } });
}
