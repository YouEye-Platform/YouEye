/**
 * Logout API Route
 * 
 * POST /api/auth/logout (and /settings/api/auth/logout)
 * Clears the session cookies; same-origin requests only
 */

import { NextRequest, NextResponse } from 'next/server';
import { clearSessionCookies, getSession } from '@/lib/auth';
import { getIdentitySessionId } from '@/lib/identity/http';
import { revokeIdentitySession } from '@/lib/identity/store';
import { getIdentityConfig } from '@/lib/identity/config';
import { SESSION_COOKIE as ID_SESSION_COOKIE } from '@/lib/identity/tokens';
import { queueSessionLogout } from '@/lib/identity/backchannel-logout';
import { secureCookieFor } from '@/lib/auth/mode';
import { isSameOriginRequest } from '@/lib/identity/same-origin';
import { who } from "@/lib/log";
import { isIdentityUnavailable } from '@/lib/identity/internal-api';

export async function POST(request: NextRequest) {
  // A public route (the proxy's same-origin check runs only for routes behind a session), so it checks itself: a
  // page elsewhere must not sign the admin out, nor end their YouEye ID session.
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: 'Cross-site request refused' }, { status: 403 });
  }
  try {
    // Get current session for logging
    const session = await getSession();
    
    if (session) {
      console.log(`${who(session.username)} logged out`);
    }
    // While YouEye ID does not answer, signing out still ends the Control Panel session here; its own session (and
    // the apps' sign-out) is ended by the sign-out from YouEye ID, or when it expires.
    const identitySessionId = await getIdentitySessionId(request)
      .catch(error => { if (isIdentityUnavailable(error)) return null; throw error; });
    if (identitySessionId && session?.authMethod === 'sso' && session.identitySessionId === identitySessionId) {
      await queueSessionLogout(identitySessionId);
      await revokeIdentitySession(identitySessionId);
    }

    // Clear cookies
    await clearSessionCookies();

    const response = NextResponse.json({ success: true });
    if (identitySessionId) {
      const config = await getIdentityConfig();
      response.cookies.set(ID_SESSION_COOKIE, '', { domain: config.cookieDomain, path: '/', maxAge: 0,
        httpOnly: true, secure: secureCookieFor(request), sameSite: 'lax' });
    }
    return response;
  } catch (error) {
    console.error('Logout error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
