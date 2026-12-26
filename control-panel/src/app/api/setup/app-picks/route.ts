/**
 * The apps the owner picks while the box sets itself up (docs/control-panel.md, "Apps picked during setup"). Only
 * the claimed owner's setup session; CSRF on PUT.
 *
 * GET  → `{groups, reason?, exists, apps, confirmed, outcomes}`: the starter list from the box's copy of the official
 *        Market (`?list=0` leaves it out), each app with its name, its icon address and the household folders it will
 *        see (`folders: {view, internet}`, missing when it sees none), and the kept picks with what each came to
 *        once confirmed.
 * PUT  `{apps: [...]}` → stores the whole list (starter ids, each once); 409 once the picks are confirmed.
 */
import { NextRequest, NextResponse } from 'next/server';
import { otherSessionRefusal, requireSetupSession } from '@/lib/setup/session';
import { readSetupAppPicks, readPicksBody, saveSetupAppPicks, SetupAppPicksError, type SetupAppPicks } from '@/lib/setup/app-picks';
import { readStarterMarket, starterApps } from '@/lib/setup/starter-apps';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

function picksView(picks: SetupAppPicks | null) {
  return {
    exists: picks !== null,
    apps: picks?.apps ?? [],
    confirmed: Boolean(picks?.confirmedAt),
    outcomes: picks?.outcomes ?? [],
  };
}

function failure(error: unknown, what: string): NextResponse {
  if (error instanceof SetupAppPicksError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: NO_STORE });
  const unavailable = identityUnavailableResponse(error);
  if (unavailable) return unavailable;
  console.error(`[setup/app-picks] ${what}:`, error instanceof Error ? error.message : error);
  return NextResponse.json({ error: 'Your picks could not be read or saved; the cause is in the Control Panel log.' }, { status: 500, headers: NO_STORE });
}

export async function GET(request: NextRequest) {
  try {
    const other = await otherSessionRefusal();
    if (other) return other;
    const auth = await requireSetupSession(request, { csrf: false });
    if (auth.response) return auth.response;
    const withList = request.nextUrl.searchParams.get('list') !== '0';
    const [list, picks] = await Promise.all([
      withList ? starterApps(readStarterMarket, (skip) => console.info(`[setup/app-picks] ${skip.appId} is not offered: ${skip.reason}`)) : null,
      readSetupAppPicks(),
    ]);
    return NextResponse.json({
      ...(list ? {
        groups: list.groups.map((group) => ({
          id: group.id,
          apps: group.apps.map((app) => ({
            id: app.id, name: app.name, icon: app.icon ? `/api/setup/app-picks/icon/${app.id}` : null,
            ...(app.iconDark ? { iconDark: app.iconDark === 'tile' ? app.iconDark : `/api/setup/app-picks/icon/${app.id}?dark=1` } : {}),
            ...(app.folders ? { folders: app.folders } : {}),
          })),
        })),
        ...(list.reason ? { reason: list.reason } : {}),
      } : {}),
      ...picksView(picks),
    }, { headers: NO_STORE });
  } catch (error) {
    return failure(error, 'Reading the picks');
  }
}

export async function PUT(request: NextRequest) {
  try {
    const other = await otherSessionRefusal();
    if (other) return other;
    const auth = await requireSetupSession(request);
    if (auth.response) return auth.response;
    let body: unknown;
    try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: NO_STORE }); }
    const picks = await saveSetupAppPicks(readPicksBody(body));
    return NextResponse.json(picksView(picks), { headers: NO_STORE });
  } catch (error) {
    return failure(error, 'Saving the picks');
  }
}
