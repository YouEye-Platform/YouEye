import { NextRequest, NextResponse } from 'next/server';
import { getIdentityConfig } from '@/lib/identity/config';
import { userinfo } from '@/lib/identity/http';
import { SESSION_COOKIE, lookUpIdentityToken } from '@/lib/identity/tokens';
import { evaluateAppAdmission, listAdmissionHostRoutes } from '@/lib/admission/store';
import { machineCallbacks } from '@/lib/admission/lookups';
import { admissionReconciliationState } from '@/lib/admission/projection';
import { checkForwardAuth, type ForwardAuthDeps, type ForwardAuthResult } from '@/lib/identity/forward-auth';
import { renderIdentityErrorPage } from '@/lib/identity/error-page';

function originalUrl(request: NextRequest): string {
  const proto = request.headers.get('x-forwarded-proto') === 'http' ? 'http' : 'https';
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || '';
  const uri = request.headers.get('x-forwarded-uri') || '/';
  return `${proto}://${host}${uri}`;
}

/** A browser opening a page: a GET or HEAD that asks for HTML. */
function wantsPage(request: NextRequest): boolean {
  const method = request.headers.get('x-forwarded-method') || 'GET';
  return (method === 'GET' || method === 'HEAD')
    && (request.headers.get('accept') || '').toLowerCase().includes('text/html');
}

/** Seconds until the next try, for a program (`Retry-After`) and for the page, which opens the address again itself. */
const WAIT_SECONDS = { app_starting: 5, app_off: 30 };

/** The app can't be opened now, and nobody needs to sign in for that: a page that tries again by itself, or JSON. */
async function waitAnswer(request: NextRequest, userId?: string, code: keyof typeof WAIT_SECONDS = 'app_starting'): Promise<NextResponse> {
  const seconds = WAIT_SECONDS[code];
  const headers = { 'Cache-Control': 'no-store', 'Retry-After': String(seconds) };
  if (wantsPage(request)) {
    try {
      const config = await getIdentityConfig();
      const page = await renderIdentityErrorPage({ code, status: 503, homeUrl: config.dashboardUrl,
        retryUrl: originalUrl(request), userId, ownFonts: false, reloadSeconds: seconds });
      for (const [name, value] of Object.entries(headers)) page.headers.set(name, value);
      return page;
    } catch (error) {
      // What the page needs can be missing for the same reason the app waits.
      console.warn('[identity] The waiting page could not be made:', error);
    }
  }
  return NextResponse.json({ error: 'app_policy_pending' }, { status: 503, headers });
}

const deps: ForwardAuthDeps = {
  hostRoutes: listAdmissionHostRoutes,
  machineCallbacks,
  publicAccessApplied: async appId => await admissionReconciliationState(appId) === 'applied',
  identify: async token => {
    const user = await lookUpIdentityToken(token);
    if (!user) return null;
    const info = userinfo(user);
    return {
      userId: user.id,
      headers: {
        'X-YouEye-Username': info.preferred_username,
        'X-YouEye-Groups': info.groups.join(','),
        'X-YouEye-Email': info.email,
        'X-YouEye-Name': info.name,
        'X-YouEye-Uid': info.sub,
      },
    };
  },
  evaluate: evaluateAppAdmission,
};

export async function GET(request: NextRequest) {
  const host = (request.headers.get('x-forwarded-host') || '').toLowerCase();
  const uri = request.headers.get('x-forwarded-uri') || '';
  let path: string;
  try {
    if (!uri.startsWith('/') || uri.startsWith('//')) throw new Error('Invalid route');
    path = new URL(uri, 'https://admission.invalid').pathname;
  } catch {
    return NextResponse.json({ error: 'unknown_app_route' }, { status: 403 });
  }
  // The path as the client sent it: an app's bypass list (manifest gate_bypass:) matches only when it is the same.
  const rawPath = uri.split('?', 1)[0].split('#', 1)[0];
  let result: ForwardAuthResult;
  try {
    result = await checkForwardAuth({
      host, path, rawPath,
      method: request.headers.get('x-forwarded-method') || 'GET',
      sessionToken: request.cookies.get(SESSION_COOKIE)?.value,
    }, deps);
  } catch (error) {
    // The database is not there yet, or restarts: nothing is known of the app or the person, so nothing opens.
    console.error('[identity] An app\'s access could not be looked up; the request waits:', error);
    return waitAnswer(request);
  }

  switch (result.kind) {
    case 'unknown_route':
      return NextResponse.json({ error: 'unknown_app_route' }, { status: 403 });
    case 'pass':
      return new NextResponse(null, { status: 204 });
    case 'wait':
      return waitAnswer(request);
    case 'off':
      return waitAnswer(request, result.userId, 'app_off');
    case 'login': {
      const config = await getIdentityConfig();
      const login = new URL('/identity/login', config.externalUrl);
      login.searchParams.set('return_to', originalUrl(request));
      return NextResponse.redirect(login);
    }
    case 'deny':
      if (result.pending) return waitAnswer(request, result.userId);
      // A person opening the app's page gets a page that says why (Caddy passes the answer on); the app's own
      // requests keep the JSON answer.
      if (wantsPage(request)) {
        const config = await getIdentityConfig();
        const page = await renderIdentityErrorPage({ code: 'app_access_denied', status: 403,
          homeUrl: config.dashboardUrl, retryUrl: originalUrl(request), userId: result.userId, ownFonts: false });
        page.headers.set('Cache-Control', 'no-store');
        return page;
      }
      return NextResponse.json({ error: 'app_access_denied' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    case 'allow': {
      const response = new NextResponse(null, { status: 204 });
      for (const [name, value] of Object.entries(result.headers)) response.headers.set(name, value);
      return response;
    }
  }
}
