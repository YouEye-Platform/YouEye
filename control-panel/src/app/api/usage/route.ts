/**
 * What every app and container takes of the box (docs/control-panel.md "Usage"), admins only.
 * GET /api/usage: now. `?range=day|month|year`: averages and lines over that time; `&app=<id>`: that one with every step.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { readUsage } from '@/lib/usage/read';
import { USAGE_RANGES, type UsageRange } from '@/lib/usage/types';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const range = request.nextUrl.searchParams.get('range');
  if (range !== null && !(USAGE_RANGES as readonly string[]).includes(range)) {
    return NextResponse.json({ error: 'range must be day, month or year' }, { status: 400 });
  }
  try {
    return NextResponse.json(await readUsage(range as UsageRange | null ?? undefined, request.nextUrl.searchParams.get('app') ?? undefined),
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[usage] not read:', error);
    return NextResponse.json({ error: 'The usage numbers could not be read', code: 'usage_unreadable' }, { status: 503 });
  }
}
