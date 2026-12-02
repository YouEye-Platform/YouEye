/**
 * Logout Route
 *
 * POST /api/auth/logout
 * Clears the session cookies and returns YouEye ID's end-session URL; same-origin requests only.
 */

import { NextRequest, NextResponse } from "next/server";
import { decodeJwt } from "jose";
import { clearSessionCookies, getSession, ID_TOKEN_COOKIE, ID_TOKEN_COOKIE_PATH } from "@/lib/auth";
import { getOAuthConfig } from "@/lib/auth/oauth";
import { secureCookieFor } from "@/lib/auth/secure-cookie";
import { who } from "@/lib/log-levels";
import { isSameOriginRequest } from "../../../../../../shared/same-origin";

/** The kept ID token, as `id_token_hint`, only when it names the session being ended (else YouEye ID would refuse it). */
function hintFor(token: string | undefined, identitySessionId: string | undefined): string | null {
  if (!token || !identitySessionId) return null;
  try {
    return decodeJwt(token).sid === identitySessionId ? token : null;
  } catch {
    return null;
  }
}

export async function POST(request: NextRequest) {
  // A public route (the middleware lets it through without a session), so it checks itself: a page elsewhere,
  // an app on the box included, must not sign the person out of the dashboard (as the Control Panel's).
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-site request refused" }, { status: 403 });
  }
  try {
    const session = await getSession();
    if (session) {
      console.log(`User ${who(session.username)} logged out`);
    }
    // The ID token kept at sign-in lets YouEye ID sign out at once instead of asking. A session from
    // before it was kept has none, and gets the confirmation once.
    const hint = session ? hintFor(request.cookies.get(ID_TOKEN_COOKIE)?.value, session.identitySessionId) : null;

    await clearSessionCookies();
    const config = getOAuthConfig();
    const logoutUrl = config.identityUrl && config.clientId
      ? new URL(`${config.identityUrl}/application/o/${encodeURIComponent(config.clientId)}/end-session/`)
      : null;
    if (logoutUrl) {
      if (hint) logoutUrl.searchParams.set('id_token_hint', hint);
      const uiUrl = process.env.UI_EXTERNAL_URL;
      if (uiUrl) logoutUrl.searchParams.set('post_logout_redirect_uri', `${uiUrl}/`);
    }
    const response = NextResponse.json({ success: true, logoutUrl: logoutUrl?.toString() || null });
    if (request.cookies.has(ID_TOKEN_COOKIE)) {
      // delete() writes Expires=1970; a maxAge of 0 is dropped when Next writes the header, leaving the cookie.
      response.cookies.delete({ name: ID_TOKEN_COOKIE, path: ID_TOKEN_COOKIE_PATH, httpOnly: true,
        secure: secureCookieFor(request), sameSite: "lax" });
    }
    return response;
  } catch (error) {
    console.error("Logout error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
