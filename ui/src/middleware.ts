/**
 * Next.js Middleware — Authentication Guard
 *
 * Runs before every page render and API call.
 * Verifies JWT session tokens and redirects unauthenticated users to /login.
 */

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { jwtVerify } from "jose";

/** Routes that don't require authentication */
const PUBLIC_ROUTES = [
  "/login",
  "/offline",
  "/offline.html",
  "/api/auth/sso",
  "/api/auth/callback",
  "/api/auth/logout",
  "/api/health",
  "/api/v1/branding",
  "/api/v1/branding/icon",
  "/api/v1/header/config",
  "/api/v1/widgets",
  "/api/v1/user/avatar",  // Public: profile pictures are served without auth
  "/api/v1/onboarding",
  "/api/v1/notifications",  // Auth handled at route level (session, bridge token, app-slug)
  "/api/v1/my-connections",  // Auth at route level via X-YouEye-App header (app-to-UI)
  "/api/apps/v1/proxy",  // Auth at route level via app token and active connection grants
  "/api/apps/v1/internet",  // Auth at route level via app token and internet permission grants
  "/api/apps/v1/credential-probe", // Current app credential only; no user/platform data
  "/api/apps/v1/platform", // The app's token only (validateAppToken): platform facts, no user data
];

/**
 * The only routes a request with an app's service headers (`X-YouEye-App` + `X-YouEye-User`) reaches without a
 * session: each checks the app's credential itself. App containers reach the UI directly on port 3000, so before
 * 0.6.21 the bare headers opened every /api/ route (tests/app-reachable-routes.spec.ts lists every route's check).
 */
const APP_SERVICE_ROUTES: RegExp[] = [
  /^\/api\/apps\/v1\/(credential-probe|internet|platform)$/,
  /^\/api\/apps\/v1\/proxy\/[^/]+\/.+$/,
  /^\/api\/v1\/apps\/surfaces$/,
  /^\/api\/v1\/apps\/[^/]+\/(launch-requirements|user-settings)$/,
  /^\/api\/v1\/(header\/config|my-connections|notifications|permissions\/check|permissions\/request|themes\/active|timeline|timeline\/collection)$/,
];

/** The only routes a request with `X-UI-Bridge-Token` reaches without a session: each checks the token itself. */
const BRIDGE_ROUTES: RegExp[] = [
  /^\/api\/ui-bridge\/.+$/,
  /^\/api\/v1\/(users|notifications|apps\/register|apps\/sso-entry-url)$/,
  /^\/api\/v1\/apps\/[^/]+\/(manifest|status|unregister)$/,
];

const RETIRED_PUBLIC_404_ROUTES = [
  "/app-market",
  "/app-store",
];

/** Static resource patterns to skip */
const STATIC_PATTERNS = ["/_next/", "/favicon.ico", "/icon", "/apple-icon", "/icons/", "/branding/", "/user-assets/", "/fonts/", "/mytitle/fonts/", "/onboarding-fonts/", "/sw.js", "/serwist-", "/manifest.webmanifest"];

function getJWTSecret(): Uint8Array | null {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) return null;
  return new TextEncoder().encode(secret);
}

function isSSOConfiguredForMiddleware(): boolean {
  return Boolean(
    process.env.IDENTITY_URL &&
      process.env.IDENTITY_CLIENT_ID &&
      process.env.IDENTITY_CLIENT_SECRET
  );
}

function loginRedirectFor(request: NextRequest): URL {
  const target = new URL(isSSOConfiguredForMiddleware() ? "/api/auth/sso" : "/login", request.url);
  target.searchParams.set("redirect", request.nextUrl.pathname + request.nextUrl.search);
  return target;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Skip static resources
  if (STATIC_PATTERNS.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  // Allow public routes
  if (PUBLIC_ROUTES.some((r) => pathname === r || pathname.startsWith(r + "/"))) {
    return NextResponse.next();
  }

  // Retired routes should fall through to Next.js not-found instead of sending
  // users through an obsolete login/redirect path.
  if (RETIRED_PUBLIC_404_ROUTES.some((r) => pathname === r || pathname.startsWith(r + "/"))) {
    return NextResponse.next();
  }

  // Service-to-service requests from native apps (Incus internal network), only to the routes that check the app's
  // credential themselves (resolveServiceAuth / validateAppToken). Anything else with these headers needs a session.
  const serviceApp = request.headers.get("x-youeye-app");
  const serviceUser = request.headers.get("x-youeye-user");
  if (serviceApp && serviceUser && APP_SERVICE_ROUTES.some((route) => route.test(pathname))) {
    return NextResponse.next();
  }

  // Control Panel → UI bridge requests (server-to-server), only to the routes that check the bridge token
  // themselves (verifyBridgeToken / authorizeCredentialBridge).
  if (request.headers.has("x-ui-bridge-token") && BRIDGE_ROUTES.some((route) => route.test(pathname))) {
    return NextResponse.next();
  }

  // Check session cookie
  const sessionCookie = request.cookies.get("ye-ui-session");

  if (!sessionCookie?.value) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    return NextResponse.redirect(loginRedirectFor(request));
  }

  // Verify JWT
  const secret = getJWTSecret();
  if (!secret) {
    // Can't verify — let through, page will handle
    return NextResponse.next();
  }

  try {
    const { payload } = await jwtVerify(sessionCookie.value, secret);
    // The ID cookie is shared by the platform's parent domain. Check it on
    // protected browser requests so revocation takes effect across devices.
    const identityUrl = process.env.IDENTITY_INTERNAL_URL || process.env.IDENTITY_URL;
    if (identityUrl) {
      if (typeof payload.identityId !== 'string') throw new Error('Missing identity subject');
      if (typeof payload.identitySessionId !== 'string') throw new Error('Missing identity session');
      const cookie = request.headers.get('cookie') || '';
      const check = await fetch(`${identityUrl}/identity/session/check`, {
        headers: { cookie, 'x-youeye-expected-sub': payload.identityId, 'x-youeye-expected-sid': payload.identitySessionId }, cache: 'no-store', signal: AbortSignal.timeout(5000),
      });
      if (check.status !== 204) throw new Error('Identity session ended');
    }
    return NextResponse.next();
  } catch {
    // Invalid or expired token — redirect to login
    const response = pathname.startsWith("/api/")
      ? NextResponse.json({ error: "Session expired" }, { status: 401 })
      : NextResponse.redirect(loginRedirectFor(request));

    response.cookies.delete("ye-ui-session");
    response.cookies.delete("ye-ui-csrf");
    return response;
  }
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|icons).*)",
  ],
};
