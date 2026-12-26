/**
 * GET /api/setup/owner-name → `{lastName}`: the claimed owner's last name, which setup suggests a server name from
 * (`lib/setup/household-name.ts`). Only that owner's own setup session: anyone else, signed in or not, gets 403, and
 * what is told before a sign-in (`/api/appliance/claim`) never holds a person's name.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireSetupSession } from '@/lib/setup/session';
import { getUserById } from '@/lib/identity/store';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET(request: NextRequest) {
  try {
    const auth = await requireSetupSession(request, { csrf: false });
    if (auth.response) return NextResponse.json({ error: 'Only the setup of this server can read this.' }, { status: 403, headers: NO_STORE });
    const owner = await getUserById(auth.session.setupOwnerId);
    return NextResponse.json({ lastName: owner?.last_name ?? '' }, { headers: NO_STORE });
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    console.error('[setup/owner-name] Reading the owner:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Your name could not be read.' }, { status: 500, headers: NO_STORE });
  }
}
