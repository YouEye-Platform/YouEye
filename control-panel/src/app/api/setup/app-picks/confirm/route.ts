/**
 * POST /api/setup/app-picks/confirm: the owner pressed Continue once the server is ready. The kept picks are queued as
 * the owner, one install after another, and marked confirmed with what each came to (`lib/setup/app-picks.ts`).
 * Only the claimed owner's setup session, with CSRF; 409 before setup is done; 503 while YouEye ID does not answer
 * (after a minute's wait; the picks stay unconfirmed). Confirming again queues nothing again.
 */
import { NextRequest, NextResponse } from 'next/server';
import { otherSessionRefusal, requireSetupSession } from '@/lib/setup/session';
import { SetupAppPicksError } from '@/lib/setup/app-picks';
import { confirmPicksAsOwner } from '@/lib/setup/app-picks-queue';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { queueStoppedResponse } from '@/lib/http/lifecycle-busy';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: NextRequest) {
  try {
    const other = await otherSessionRefusal();
    if (other) return other;
    const auth = await requireSetupSession(request);
    if (auth.response) return auth.response;
    const result = await confirmPicksAsOwner({ id: auth.session.setupOwnerId, username: auth.session.username });
    if (result.state === 'none') return NextResponse.json({ exists: false, apps: [], confirmed: false, outcomes: [] }, { headers: NO_STORE });
    return NextResponse.json({
      exists: true, apps: result.picks.apps, confirmed: true, outcomes: result.picks.outcomes ?? [], queuedNow: result.queuedNow,
    }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof SetupAppPicksError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: NO_STORE });
    }
    const unavailable = identityUnavailableResponse(error) ?? queueStoppedResponse(error);
    if (unavailable) return unavailable;
    console.error('[setup/app-picks] Confirming the picks:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Your picks could not be passed on; the cause is in the Control Panel log.' }, { status: 500, headers: NO_STORE });
  }
}
