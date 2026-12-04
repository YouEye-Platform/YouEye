import { NextRequest, NextResponse } from 'next/server';
import { getIdentityConfig } from '@/lib/identity/config';
import { getClient, revokeIdentitySession, type IdentityClient } from '@/lib/identity/store';
import { getIdentitySession, getIdentitySessionId } from '@/lib/identity/http';
import { SESSION_COOKIE, verifyClientIdToken } from '@/lib/identity/tokens';
import { queueSessionLogout } from '@/lib/identity/backchannel-logout';
import { identitySearchParams } from '@/lib/identity/authorize-query';
import { secureCookieFor } from '@/lib/auth/mode';
import { isSameOriginFormPost } from '@/lib/identity/same-origin';
import { renderEndSessionConfirmation } from '@/lib/identity/end-session-confirm';

type Context = { params: Promise<{ clientId: string }> };

interface EndSessionRequest {
  client: IdentityClient;
  clientId: string;
  query: URLSearchParams;
  requestedRedirect: string | null;
}

/** The client and its post-logout redirect, checked; or the error answer. */
async function readEndSession(request: NextRequest, context: Context): Promise<EndSessionRequest | NextResponse> {
  const { clientId } = await context.params;
  const client = await getClient(clientId);
  if (!client) return NextResponse.json({ error: 'unknown_client' }, { status: 404 });
  const query = identitySearchParams(request);
  const requestedRedirect = query.get('post_logout_redirect_uri');
  if (requestedRedirect && !client.post_logout_redirect_uris.includes(requestedRedirect)) {
    return NextResponse.json({ error: 'invalid_post_logout_redirect_uri' }, { status: 400 });
  }
  return { client, clientId, query, requestedRedirect };
}

/** A 303 to the client's checked post-logout redirect (with its `state`), else to `fallback`. */
function finishedRedirect({ query, requestedRedirect }: EndSessionRequest, fallback: string) {
  const redirect = new URL(requestedRedirect || fallback);
  const state = query.get('state');
  if (state && requestedRedirect) redirect.searchParams.set('state', state);
  // 303: after the confirmation's POST the browser follows with a GET.
  return NextResponse.redirect(redirect, 303);
}

/** End the current YouEye ID session (if any) and send the browser on. */
async function endSession(request: NextRequest, checked: EndSessionRequest, currentSessionId: string | null) {
  const config = await getIdentityConfig();
  if (currentSessionId) {
    await queueSessionLogout(currentSessionId);
    await revokeIdentitySession(currentSessionId);
  }
  const response = finishedRedirect(checked, config.externalUrl);
  response.cookies.set(SESSION_COOKIE, '', {
    domain: config.cookieDomain, path: '/', maxAge: 0,
    httpOnly: true, secure: secureCookieFor(request), sameSite: 'lax',
  });
  return response;
}

/**
 * RP-initiated logout. With a valid `id_token_hint` for the current session (expired is fine) it signs out at once
 * (the client proved it holds that session's token). Without one, while someone is signed in, it asks first:
 * signing out on a bare GET let any page end the user's session with a link or an image. A valid hint when no session
 * is left goes on to the redirect (a tab left open after signing out elsewhere); a hint for another person or another
 * live session is refused.
 */
export async function GET(request: NextRequest, context: Context) {
  const checked = await readEndSession(request, context);
  if (checked instanceof NextResponse) return checked;
  const hint = checked.query.get('id_token_hint');
  // An expired hint still names its session (the dashboard keeps its ID token as long as its session). One
  // that does not verify (another client's, a key retired since) proves nothing: it is treated as no hint, so a
  // signed-in person is asked rather than shown an error.
  const hinted = hint ? await verifyClientIdToken(hint, checked.clientId, { acceptExpired: true }) : null;
  const currentUser = await getIdentitySession(request);
  const currentSessionId = await getIdentitySessionId(request);
  if (hinted && currentUser && hinted.sub !== currentUser.id) {
    return NextResponse.json({ error: 'session_mismatch' }, { status: 400 });
  }
  if (hinted?.sid && currentSessionId && hinted.sid !== currentSessionId) {
    return NextResponse.json({ error: 'session_mismatch' }, { status: 400 });
  }
  if (hinted && !currentSessionId) {
    // Nothing left to end: the person signed out elsewhere (another app, another tab) or the session expired. The
    // sign-out the client asked for has already happened, so it finishes like one, without touching any cookie.
    return finishedRedirect(checked, (await getIdentityConfig()).dashboardUrl);
  }
  // Ask only for a live session (`currentUser` is the verified one): a revoked or expired cookie has nothing to end.
  if (!hinted && currentUser && currentSessionId) {
    const config = await getIdentityConfig();
    const confirmQuery = new URLSearchParams();
    for (const key of ['post_logout_redirect_uri', 'state']) {
      const value = checked.query.get(key);
      if (value) confirmQuery.set(key, value);
    }
    return renderEndSessionConfirmation({
      clientId: checked.clientId,
      query: confirmQuery.toString(),
      stayUrl: config.dashboardUrl || config.externalUrl,
      appName: checked.client.name || checked.clientId,
      userId: currentUser.id,
    });
  }
  return endSession(request, checked, currentSessionId);
}

/** The confirmation's "Sign out": only from YouEye ID's own page. */
export async function POST(request: NextRequest, context: Context) {
  if (!isSameOriginFormPost(request)) {
    return NextResponse.json({ error: 'cross_site_request' }, { status: 403 });
  }
  const checked = await readEndSession(request, context);
  if (checked instanceof NextResponse) return checked;
  return endSession(request, checked, await getIdentitySessionId(request));
}
