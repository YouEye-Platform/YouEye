/**
 * Notifications API
 *
 * GET  /api/v1/notifications — the person's notifications (`limit`, `offset`, `read`, `search`, `app` = a group),
 *                              each with `group`, and `surface` only for an app's own notification that its app draws
 * POST /api/v1/notifications — make one (an app for its admitted acting user, the Control Panel's bridge, a session)
 * Clearing and reading in bulk: `clear/route.ts` and `read/route.ts`; one at a time: `[id]/route.ts`.
 *
 * Inbox management requires a platform browser session. App services may
 * send to their admitted acting user with notifications:send permission;
 * that permission does not expose the user's other applications' messages.
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { resolveServiceAuth } from "@/lib/auth/service";
import { checkPermission } from '@/lib/db/queries/permissions';
import { getBridgeToken } from "@/lib/admin/bridge-client";
import { authorizeCredentialBridge } from "@/lib/auth/app-credential-readiness";
import {
  getUserNotifications,
  getUnreadCount,
  getNotificationCount,
  getNotificationGroupCounts,
  createNotification,
} from "@/lib/db/queries/notifications";
import { getNotificationsOff } from "@/lib/db/queries/settings";
import { getNotificationSurfaceMap, getAppMetaMap, type NotificationSurfaceEntry } from "@/lib/db/queries/app-management";
import { publicAppOrigin, publicBaseDomain } from "@/lib/surfaces/app-url";
import { checkRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import {
  chooseNotificationSurface,
  notificationGroup,
  notificationSender,
  storedSurfaceId,
  YOUEYE_GROUP,
} from "@/lib/notifications/surface";
import { notificationAction, shownAction } from "@/lib/notifications/action-url";
import { claimsDrive, driveCaller } from "@/lib/drive-pages";
import { getDrivePages } from "@/lib/db/queries/drive-pages";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";

async function resolveInboxUserId(): Promise<string | null> {
  const session = await getSession();
  return session?.userId ?? null;
}

/** An unknown `surface_id` is logged once per app and id (the row falls back to the app's first surface). */
const reportedUnknownSurfaces = new Set<string>();
function reportUnknownSurface(appId: string, surfaceId: string) {
  const key = `${appId}\u0000${surfaceId}`;
  if (reportedUnknownSurfaces.has(key) || reportedUnknownSurfaces.size > 500) return;
  reportedUnknownSurfaces.add(key);
  console.warn(`[notifications] ${appId} named notification surface "${surfaceId}", which it does not declare; its first one shows instead`);
}

export async function GET(request: NextRequest) {
  // Drive's own server (its key, a person on the Drive list) reads that person's unread count, nothing else.
  if (claimsDrive(request.headers)) {
    const caller = driveCaller(request.headers, await getDrivePages().catch(() => null));
    const [user] = caller
      ? await db.select({ id: users.id }).from(users).where(eq(users.identityId, caller.subject)).limit(1)
      : [];
    if (!user) return NextResponse.json({ error: "Drive's key and a person who may use Drive required" }, { status: 403 });
    const unread = await getUnreadCount(user.id, await getNotificationsOff(user.id));
    return NextResponse.json({ unread_count: unread }, { headers: { "Cache-Control": "private, no-store" } });
  }
  const userId = await resolveInboxUserId();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const limit = Math.max(1, Math.min(parseInt(searchParams.get("limit") ?? "20") || 20, 100));
  const offset = Math.max(0, parseInt(searchParams.get("offset") ?? "0") || 0);
  const type = searchParams.get("type") || undefined;
  const readParam = searchParams.get("read");
  const read = readParam === "true" ? true : readParam === "false" ? false : undefined;
  const search = searchParams.get("search")?.slice(0, 200) || undefined;
  const app = searchParams.get("app") ? notificationGroup(searchParams.get("app")) : undefined;

  const off = await getNotificationsOff(userId);
  const filters = { type, read, search, app, off };

  const [notifs, unreadCount, totalCount, groupCounts, surfaceEntries, appMetaById] = await Promise.all([
    getUserNotifications(userId, { ...filters, limit, offset }),
    getUnreadCount(userId, off),
    getNotificationCount(userId, filters),
    getNotificationGroupCounts(userId, filters),
    getNotificationSurfaceMap(),
    // App icon/accent/name for each notification's header (same source the timeline feed uses — anti-impersonation:
    // drawn by YouEye, not supplied by the app).
    getAppMetaMap(),
  ]);
  // Each surface carries its app's public address: `https://<its subdomain>.<the box's domain>`, built here
  // like every other app link, so the embed never guesses a host from the page's address. None (no subdomain, or
  // the dashboard reached by IP address): the notification shows its standard row.
  const baseDomain = publicBaseDomain(request.headers.get("host"), false);
  const withAddress = ({ subdomain, ...surface }: NotificationSurfaceEntry) =>
    ({ ...surface, app_url: publicAppOrigin(subdomain, baseDomain) });
  const surfacesByApp = Object.fromEntries(Object.entries(surfaceEntries).map(([appId, entries]) => [appId, entries.map(withAddress)]));
  const notifications = notifs.map((notif) => {
    const surface = chooseNotificationSurface(notif, surfacesByApp, reportUnknownSurface);
    // Rows from earlier builds were stored unchecked: a link that is not safe is left out.
    const row = { ...notif, action: shownAction(notif.action), group: notificationGroup(notif.appId) };
    return surface ? { ...row, surface } : row;
  });

  // Each group's name, icon and colour, keyed by group (an app's id without `ye-`; YouEye's own as "YouEye").
  const appMeta: Record<string, { name: string; icon: string | null; icon_dark: string | null; category: string | null; accent_color: string | null }> = {
    [YOUEYE_GROUP]: { name: "YouEye", icon: null, icon_dark: null, category: null, accent_color: null },
  };
  for (const [appId, meta] of Object.entries(appMetaById)) {
    const group = notificationGroup(appId);
    if (group === YOUEYE_GROUP || (appMeta[group] && appId !== group)) continue;
    appMeta[group] = { name: meta.name, icon: meta.icon, icon_dark: meta.icon_dark, category: meta.category, accent_color: meta.accent_color };
  }

  return NextResponse.json({
    notifications,
    unread_count: unreadCount,
    total: totalCount,
    group_counts: groupCounts,
    // Each app's default (first) notification surface, as before.
    notification_surfaces: Object.fromEntries(Object.entries(surfacesByApp).map(([appId, list]) => [appId, list[0]])),
    app_meta: appMeta,
    // The apps whose own notifications this person turned off (their groups may still hold YouEye's notices).
    notifications_off: off,
  });
}

/**
 * Validate bridge token from request headers.
 * Returns true if token is valid, false otherwise.
 */
function validateBridgeAuth(request: NextRequest): boolean {
  return authorizeCredentialBridge(request, getBridgeToken());
}

export async function POST(request: NextRequest) {
  // Support session auth, bridge token auth (Control Panel→UI), or service auth (native apps with token)
  let session: Awaited<ReturnType<typeof getSession>> = null;
  try {
    session = await getSession();
  } catch {
    // getSession() throws if JWT_SECRET is not configured — that's fine for
    // non-session auth paths (bridge token, service auth)
  }
  const isBridgeAuth = validateBridgeAuth(request);
  if (request.headers.has("x-ui-bridge-token")
    && (!isBridgeAuth || request.headers.has("authorization")
      || request.headers.has("x-youeye-app") || request.headers.has("x-youeye-user"))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const serviceUser = !session && !isBridgeAuth
    ? await resolveServiceAuth(request)
    : null;

  if (!session && !isBridgeAuth && !serviceUser) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const actingApp = serviceUser ? request.headers.get('x-youeye-app') : session?.actingAppId;
  if (actingApp && !await checkPermission((serviceUser?.id || session?.userId)!, actingApp, 'notifications:send')) {
    return NextResponse.json({ error: 'notifications:send permission required' }, { status: 403 });
  }

  // Rate limit inter-app notification ingest (skip for bridge auth — that's Control Panel system calls)
  if (!isBridgeAuth && !session) {
    const appSlug = request.headers.get("x-youeye-app") ?? "unknown";
    const rlResult = checkRateLimit(appSlug, "notifications", RATE_LIMITS.notifications);
    if (!rlResult.allowed) {
      const retryAfter = Math.ceil(rlResult.resetMs / 1000);
      return NextResponse.json(
        { error: "Too Many Requests", retry_after: retryAfter },
        { status: 429, headers: { "Retry-After": String(retryAfter) } }
      );
    }
  }

  try {
    const body = await request.json();

    if (!body.title || typeof body.title !== "string") {
      return NextResponse.json(
        { error: "Missing or invalid 'title'" },
        { status: 400 }
      );
    }

    if (serviceUser && (
      (body.user_id !== undefined && body.user_id !== serviceUser.id && body.user_id !== serviceUser.identityId)
      || (body.app_id !== undefined && body.app_id !== serviceUser.appId)
    )) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    if (session && body.user_id !== undefined && body.user_id !== session.userId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const userId = serviceUser?.id ?? session?.userId ?? body.user_id;
    if (!userId) {
      return NextResponse.json(
        { error: "Missing user_id for non-session-authenticated request" },
        { status: 400 }
      );
    }

    // Who sent it: the app itself (its credential, or its own browser origin) or YouEye (the bridge, a session).
    const from = notificationSender({
      bridge: isBridgeAuth,
      serviceApp: serviceUser ? serviceUser.appId ?? actingApp : null,
      actingApp: serviceUser ? null : session?.actingAppId,
    });
    if (from.sender === "app" && body.app_id !== undefined && body.app_id !== from.appId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    // An app whose id reads as YouEye's own group would show its notifications under YouEye's name and mark.
    if (from.sender === "app" && notificationGroup(from.appId) === YOUEYE_GROUP) {
      return NextResponse.json({ error: "This app id is reserved for YouEye's own notices" }, { status: 403 });
    }
    const appId = from.sender === "app" ? from.appId : body.app_id;
    // A click on the card goes to its action link, inside the dashboard: only a web address or a dashboard path.
    const action = notificationAction(body);
    if (action === false) {
      return NextResponse.json({ error: "action url must be an http(s) address or a path starting with /" }, { status: 400 });
    }

    // The person turned this app's notifications off: nothing is stored, and the app still hears success, so it
    // does not try again. YouEye's own notices about the app still come.
    if (from.sender === "app" && (await getNotificationsOff(userId)).includes(notificationGroup(from.appId))) {
      return NextResponse.json({ delivered: false }, { status: 202 });
    }

    const notif = await createNotification({
      userId,
      type: body.type ?? "info",
      title: body.title,
      message: body.message ?? body.body,
      appId,
      action: action ? { ...action } : undefined,
      sender: from.sender,
      surfaceId: from.sender === "app" ? storedSurfaceId(body) : null,
    });

    return NextResponse.json(notif, { status: 201 });
  } catch {
    return NextResponse.json(
      { error: "Invalid notification data" },
      { status: 400 }
    );
  }
}
