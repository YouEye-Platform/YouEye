import type { IncomingHttpHeaders } from "node:http";
import { NextRequest, NextResponse } from "next/server";
import { validateAppToken } from "@/lib/auth/app-token";
import { resolveServiceAuth } from "@/lib/auth/service";
import { getApp } from "@/lib/db/queries/app-management";
import { checkPermission } from "@/lib/db/queries/permissions";
import { findInternetScope, permissionForInternetHost } from "@/lib/internet/scopes";
import { decodedUpstreamResponse, upstreamAcceptEncoding } from "@/lib/internet/decoded-body";
import { pinnedProxyRequest, resolvePublicTarget } from "@/lib/internet/public-target";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
  "cookie",
]);

function normalizeAppId(appId: string): string {
  return appId;
}

function parseTargetUrl(request: NextRequest): URL | null {
  const raw = request.nextUrl.searchParams.get("url");
  if (!raw) return null;
  try {
    const url = new URL(raw);
    // No user:password@ (fetch refused it; node:https would send it as Basic authorization).
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/**
 * Never forwarded upstream: the box's own credentials and service headers, the body framing (set anew), and the app's
 * own Accept-Encoding (the gateway asks for what it decodes, see decoded-body.ts).
 */
const DROPPED_REQUEST_HEADERS = new Set(["content-length", "x-ui-bridge-token", "x-app-slug", "accept-encoding"]);

function copyRequestHeaders(request: NextRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of request.headers) {
    const name = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name) || DROPPED_REQUEST_HEADERS.has(name)) continue;
    if (name.startsWith("x-youeye-")) continue;
    headers[name] = value;
  }
  headers["accept-encoding"] = upstreamAcceptEncoding("range" in headers);
  return headers;
}

// The body goes to the app decoded, without content-encoding or content-length (decodedUpstreamResponse drops them).
function copyResponseHeaders(upstream: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(upstream)) {
    const name = key.toLowerCase();
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name)) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

async function proxy(request: NextRequest) {
  const rawAppId = request.headers.get("x-youeye-app");
  if (!rawAppId) {
    return NextResponse.json({ error: "Missing X-YouEye-App header" }, { status: 401 });
  }

  const tokenResult = await validateAppToken(request);
  if (!tokenResult) {
    return NextResponse.json({ error: "Invalid or missing app token" }, { status: 401 });
  }

  const sourceAppId = normalizeAppId(rawAppId);
  if (normalizeAppId(tokenResult.appId) !== sourceAppId) {
    return NextResponse.json({ error: "App token does not match X-YouEye-App" }, { status: 403 });
  }

  const targetUrl = parseTargetUrl(request);
  if (!targetUrl) {
    return NextResponse.json({ error: "A valid https url query parameter is required" }, { status: 400 });
  }

  const app = await getApp(sourceAppId);
  if (!app) {
    return NextResponse.json({ error: `App "${rawAppId}" not registered` }, { status: 403 });
  }

  const manifest = (app.manifest as Record<string, unknown> | null) ?? null;
  const scope = findInternetScope(manifest, targetUrl, request.method);
  if (!scope) {
    return NextResponse.json({ error: `Internet target is not declared for ${sourceAppId}` }, { status: 403 });
  }

  // Resolved once: the request below connects to this checked address only.
  const pinned = await resolvePublicTarget(targetUrl.hostname);
  if (!pinned) {
    return NextResponse.json({ error: "Internet proxy target is not public" }, { status: 403 });
  }

  const serviceUser = await resolveServiceAuth(request);
  {
    if (!serviceUser) {
      return NextResponse.json({ error: "Internet proxy requires current user identity" }, { status: 401 });
    }
    const granted = await checkPermission(serviceUser.id, sourceAppId, permissionForInternetHost(scope.host));
    if (!granted) {
      return NextResponse.json({ error: `Internet access to ${scope.host} is not allowed for this user` }, { status: 403 });
    }
  }

  const body = request.method !== "GET" && request.method !== "HEAD" ? Buffer.from(await request.arrayBuffer()) : undefined;
  let upstream;
  try {
    // Never follows a redirect: the app gets the 3xx and asks again, through the same checks.
    upstream = await pinnedProxyRequest(targetUrl, pinned, { method: request.method, headers: copyRequestHeaders(request), body });
  } catch {
    return NextResponse.json({ error: "Internet proxy target could not be reached" }, { status: 502 });
  }
  const location = upstream.headers.location;
  if (location && upstream.status >= 300 && upstream.status < 400) {
    try {
      const redirectUrl = new URL(location, targetUrl);
      const redirectScope = findInternetScope(manifest, redirectUrl, request.method);
      if (!redirectScope || redirectScope.host !== scope.host || !(await resolvePublicTarget(redirectUrl.hostname))) {
        await upstream.body?.cancel();
        return NextResponse.json({ error: "Upstream redirect leaves allowed internet scope" }, { status: 403 });
      }
    } catch {
      await upstream.body?.cancel();
      return NextResponse.json({ error: "Invalid upstream redirect" }, { status: 502 });
    }
  }

  return decodedUpstreamResponse({
    status: upstream.status,
    statusText: upstream.statusText,
    headers: copyResponseHeaders(upstream.headers),
    body: upstream.body,
  }, request.method, request.signal);
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
export const HEAD = proxy;
