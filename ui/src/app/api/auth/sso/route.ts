/**
 * SSO Initiation Route
 *
 * GET /api/auth/sso
 * Redirects the user to the identity provider OAuth2 authorize endpoint.
 * Stores a random state parameter in a cookie for CSRF protection.
 *
 * IMPORTANT: The oauth-state cookie MUST be set directly on the
 * NextResponse.redirect() object — NOT via cookies() from next/headers.
 * Using cookies().set() writes to the implicit response context, which
 * may not be merged into NewResponse.redirect() in all Next.js versions,
 * causing the "Invalid state" error on callback.
 */

import { NextRequest, NextResponse } from "next/server";
import { excessOAuthTransactions, oauthTransactionName, oauthTransactionValue, safeOAuthReturn } from "../../../../../../shared/oauth-transaction";
import { buildAuthorizeUrl, generateOAuthState, isSSOConfigured } from "@/lib/auth";
import { secureCookieFor } from "@/lib/auth/secure-cookie";

export async function GET(request: NextRequest) {
  if (!isSSOConfigured()) {
    return NextResponse.json({ error: "SSO not configured" }, { status: 503 });
  }

  // Build redirect URI using UI_EXTERNAL_URL or request headers
  const externalUrl = process.env.UI_EXTERNAL_URL;
  let redirectUri: string;

  if (externalUrl) {
    redirectUri = `${externalUrl}/api/auth/callback`;
  } else {
    const host = request.headers.get("host") || "";
    const proto = request.headers.get("x-forwarded-proto") || "http";
    redirectUri = `${proto}://${host}/api/auth/callback`;
  }

  // Generate CSRF state
  const state = generateOAuthState();

  // Secure on the box's name; on an address over plain http not, or the browser drops it.
  const useSecure = secureCookieFor(request);

  // Build redirect to identity provider authorize URL
  const authorizeUrl = buildAuthorizeUrl(redirectUri, state);
  const response = NextResponse.redirect(authorizeUrl);

  // Set this attempt cookie directly on the redirect response.
  // This guarantees the Set-Cookie header is included in the 302 response.
  for (const name of excessOAuthTransactions("ui", request.cookies.getAll().map(cookie => cookie.name))) response.cookies.delete(name);
  response.cookies.set(oauthTransactionName("ui", state)!, oauthTransactionValue(state, safeOAuthReturn(request.nextUrl.searchParams.get("redirect"))), {
    httpOnly: true,
    secure: useSecure,
    sameSite: "lax",
    maxAge: 300, // 5 minutes
    path: "/",
  });

  return response;
}
