/**
 * Next.js Proxy (formerly Middleware) — Authentication Guard
 *
 * Runs before every page render and API call, on the Node.js runtime (Next 16's default for proxy.ts).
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
  "/api/apps/v1/notify", // An app's own messages: its notification token only (receiveNotice), from the app networks only
  "/api/apps/v1/inter-app-ticket", // The app's token only (validateAppToken) and a one-use ticket issued for it
];

/**
 * The only routes a request with an app's service headers (`X-YouEye-App` + `X-YouEye-User`) reaches without a
 * session: each checks the app's credential itself. App containers reach the UI directly on port 3000, so before
 * 0.6.21 the bare headers opened every /api/ route (tests/app-reachable-routes.spec.ts lists every route's check).
 */
const APP_SERVICE_ROUTES: RegExp[] = [
  /^\/api\/apps\/v1\/(credential-probe|internet|platform|inter-app-ticket)$/,
  /^\/api\/apps\/v1\/proxy\/[^/]+\/.+$/,
  /^\/api\/v1\/apps\/surfaces$/,
  /^\/api\/v1\/apps\/[^/]+\/(launch-requirements|user-settings)$/,
  /^\/api\/v1\/(header\/config|my-connections|notifications|permissions\/check|permissions\/request|themes\/active|timeline|timeline\/collection)$/,
];

/** The only routes a request with `X-UI-Bridge-Token` reaches without a session: each checks the token itself. */
const BRIDGE_ROUTES: RegExp[] = [
  /^\/api\/ui-bridge\/.+$/,
  /^\/api\/v1\/(users|notifications|apps\/register|apps\/sso-entry-url|apps\/icons|apps\/install-queue)$/,
  /^\/api\/v1\/apps\/[^/]+\/(manifest|status|unregister)$/,
];

/** The only routes a request with `X-Agent-Bridge-Token` (youeye-api's own key) reaches: each checks it itself. */
const AGENT_BRIDGE_ROUTES: RegExp[] = [
  /^\/api\/agent-bridge\/.+$/,
];

/**
 * The only routes a request YouEye ID signed (`Authorization: Bearer`, lib/agents/timeline-request.ts) reaches: each
 * checks the signature itself.
 */
const IDENTITY_REQUEST_ROUTES: RegExp[] = [
  /^\/api\/agent-timeline\/[^/]+$/,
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

function isSSOConfiguredForProxy(): boolean {
  return Boolean(
    process.env.IDENTITY_URL &&
      process.env.IDENTITY_CLIENT_ID &&
      process.env.IDENTITY_CLIENT_SECRET
  );
}

function loginRedirectFor(request: NextRequest): URL {
  const target = new URL(isSSOConfiguredForProxy() ? "/api/auth/sso" : "/login", request.url);
  target.searchParams.set("redirect", request.nextUrl.pathname + request.nextUrl.search);
  return target;
}

/**
 * The `Content-Security-Policy` of `/embed/account`: only the dashboard (`'self'`) and the box's own names (the
 * request's host and its subdomains, on any port, on this page's scheme) may frame the menu, so another site can't
 * lay its rows under a lure. `host` is the request's Host header; anything that is not a plain host name gets
 * `'self'` alone.
 */
export function accountFrameAncestors(host: string | null | undefined): string {
  // The same names `publicBaseDomain` gives the apps' addresses: a trailing dot dropped, at least one dot, no address.
  const name = (host ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (/^[\d.]+$/.test(name) || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(name)) {
    return "frame-ancestors 'self'";
  }
  return `frame-ancestors 'self' ${name}:* *.${name}:*`;
}

export async function proxy(request: NextRequest) {
  const response = await guard(request);
  // The account menu is framed by the native apps: by the box's own names only.
  if (request.nextUrl.pathname === "/embed/account") {
    response.headers.set("Content-Security-Policy", accountFrameAncestors(request.headers.get("host")));
  }
  return response;
}

async function guard(request: NextRequest): Promise<NextResponse> {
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

  // youeye-api → UI agent bridge (server-to-server): only the read routes that check youeye-api's key themselves.
  if (request.headers.has("x-agent-bridge-token") && AGENT_BRIDGE_ROUTES.some((route) => route.test(pathname))) {
    return NextResponse.next();
  }

  // YouEye ID → dashboard, about a person's timeline key for their agents: the route checks YouEye ID's signature.
  if (request.method === "POST" && request.headers.get("authorization")?.startsWith("Bearer ")
    && IDENTITY_REQUEST_ROUTES.some((route) => route.test(pathname))) {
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
