import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { SpineAPIError } from '@/lib/spine/client';
import { normalizeWindow, validTimeZone, writeAutoUpdateSettings, type AutoUpdateChange } from '@/lib/updates/auto-settings';
import { describeUpdates } from '@/lib/updates/updates-view';
import { startTimezoneMoveAfterSave } from '@/lib/market/timezone-move';

export const dynamic = 'force-dynamic';

/**
 * Settings → Updates: the switches, the nightly window, the box's time zone and what was updated. Admins only. A new
 * zone reaches the apps at once (`timezone-move.ts`).
 */
export async function GET() {
  if (!(await getSession())?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    return NextResponse.json(await describeUpdates(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Update settings unavailable' }, { status: 503 });
  }
}

const KEYS = new Set(['system', 'apps', 'window', 'timezone']);

/** Changes any of { system, apps, window: { start, end }, timezone }; answers as GET does. */
export async function PATCH(request: NextRequest) {
  if (!(await getSession())?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? '')) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0 || Object.keys(body).some(key => !KEYS.has(key))) {
    return NextResponse.json({ error: 'Send any of system, apps, window and timezone' }, { status: 400 });
  }
  const change: AutoUpdateChange = {};
  for (const key of ['system', 'apps'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') return NextResponse.json({ error: `${key} must be true or false` }, { status: 400 });
    change[key] = body[key] as boolean;
  }
  if (body.window !== undefined) {
    const window = normalizeWindow(body.window);
    if (!window) return NextResponse.json({ error: 'window needs a start and an end like 03:00, two different times' }, { status: 400 });
    change.window = window;
  }
  if (body.timezone !== undefined) {
    if (!validTimeZone(body.timezone)) return NextResponse.json({ error: 'Unknown time zone' }, { status: 400 });
    change.timezone = body.timezone;
  }
  try {
    const settings = await writeAutoUpdateSettings(change);
    // Apps take the new zone now, one at a time, each restarted once (in the background: this answers at once).
    if (change.timezone !== undefined) startTimezoneMoveAfterSave(settings.timezone);
    return NextResponse.json(await describeUpdates(settings));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Update settings could not be saved' }, { status: error instanceof SpineAPIError ? error.statusCode : 503 });
  }
}
