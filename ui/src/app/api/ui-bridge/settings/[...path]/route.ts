import { getUserTranslator } from "@/i18n/user-translator";
import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { ensureBridgeUser, hasCompletedOnboarding, updateUserProfile } from "@/lib/db/queries/users";
import { getTimelineCollection, setTimelineCollection, TimelineCollectionError } from "@/lib/db/queries/timeline-collection";
import { getUserSettings, getSystemLanguage, removeUserSetting, setUserSetting } from "@/lib/db/queries/settings";
import { listThemes, createTheme, getUserActiveTheme, setUserActiveTheme, getDefaultTheme } from "@/lib/db/queries/themes";
import { generateCSSVariables } from "@/lib/themes/css-generator";
import { getUserAppsWithConfig, isPlatformApp, updateAppBranding, updateUserAppBranding } from "@/lib/db/queries/apps";
import { drawerAppJson, drawerJson } from "@/lib/apps/drawer-json";
import { applyLegacyDrawerUpdate } from "@/lib/apps/legacy-drawer-update";
import { parsePinTarget, pinTarget } from "@/lib/apps/pin-target";
import { evaluateLocalAdmission } from "@/lib/admission/store";
import { getDrawerPrefs, saveDrawerPrefs, saveUserWordartOverride, getUserWordartOverride, deleteUserWordartOverride } from "@/lib/db/queries/settings";
import { getBranding } from "@/lib/db/queries/branding";
import { deleteNotification, getUnreadCount, getUserNotifications, markAllNotificationsRead, markNotificationRead } from "@/lib/db/queries/notifications";
import { getAppPermissions, revokePermission } from "@/lib/db/queries/permissions";
import { describePermission } from "@/lib/permissions/descriptors";
import { hasPIN, hasActivePINSession, createPIN, changePIN, endPINSession } from "@/lib/crypto/pin-session";
import { resolveTitle } from "@youeye/branding/appearance";
import { drawnHeaderTitle } from "@/lib/drawn-title";

import { locales as SUPPORTED_LOCALES, resolvePreferredLocale } from "@/i18n/config";
import { shownAction } from "@/lib/notifications/action-url";

function validateToken(request: NextRequest): boolean {
  return verifyBridgeToken(request);
}

async function getBridgeUser(request: NextRequest) {
  if (!validateToken(request)) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const username = request.headers.get("X-YouEye-Username");
  if (!username) return { error: NextResponse.json({ error: "Missing user" }, { status: 400 }) };
  const identityId = request.headers.get('X-YouEye-Identity');
  if (!identityId) return { error: NextResponse.json({ error: 'Verified identity UUID is required' }, { status: 400 }) };
  const user = await ensureBridgeUser(username, identityId);
  const isAdmin = request.headers.get("X-YouEye-Is-Admin") === "true" || user.isAdmin;
  return { user, isAdmin };
}

async function setUserLanguage(userId: string, language: string | null) {
  if (language !== null && !SUPPORTED_LOCALES.includes(language)) {
    return NextResponse.json({ error: "Unsupported language" }, { status: 400 });
  }

  // The language only (null removes the override); every other preference is kept.
  if (language === null) await removeUserSetting(userId, ["language"]);
  else await setUserSetting(userId, ["language"], language);
  return NextResponse.json({ language, status: "saved" });
}

async function getActiveThemePayload(userId: string) {
  const [active, settings] = await Promise.all([getUserActiveTheme(userId), getUserSettings(userId)]);
  const mode = (settings.themeMode as string) ?? "system";
  const theme = active?.theme ?? await getDefaultTheme();
  if (!theme) return null;
  return {
    id: theme.id,
    name: theme.name,
    colors: theme.colors,
    isPreset: theme.isPreset,
    cssVariables: generateCSSVariables(theme.colors),
    mode,
  };
}

function getPublicHost(request: NextRequest): string {
  return request.headers.get("X-YouEye-Public-Host")
    || request.headers.get("x-forwarded-host")
    || request.headers.get("host")
    || "";
}

function getPublicProto(request: NextRequest): string {
  return request.headers.get("X-YouEye-Public-Proto")
    || request.headers.get("x-forwarded-proto")
    || "https";
}

function getUiBaseUrl(request: NextRequest): string {
  const configured = process.env.UI_EXTERNAL_URL?.replace(/\/$/, "");
  if (configured) return configured;

  const host = getPublicHost(request);
  if (!host) return "";
  return `${getPublicProto(request)}://${host}`;
}

function normalizeAvatarUrl(image: string | null | undefined, uiBaseUrl: string): string | null {
  if (!image) return null;
  if (/^(https?:|data:|blob:)/i.test(image)) return image;
  if (image.startsWith("/") && uiBaseUrl) return `${uiBaseUrl}${image}`;
  return image;
}


type RouteContext = { params: Promise<{ path: string[] }> };

/**
 * The app id after `prefix` in the path. Next has decoded the segments once already; ids that still hold escapes are
 * decoded as before, and a malformed one (a lone `%`) is null, a 400, never an exception.
 */
function idAfter(path: string, prefix: string): string | null {
  try {
    return decodeURIComponent(path.slice(prefix.length));
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest, context: RouteContext) {
  const auth = await getBridgeUser(request);
  if (auth.error) return auth.error;
  const { user } = auth;
  const path = (await context.params).path.join("/");

  if (path === "onboarding") {
    return NextResponse.json({ completed: await hasCompletedOnboarding(user.id), timeline: await getTimelineCollection(user.id), has_pin: await hasPIN(user.id) });
  }
  if (path === "timeline/collection") {
    try { return NextResponse.json(await getTimelineCollection(user.id)); }
    catch { return NextResponse.json({ error: "Collection state is unknown" }, { status: 503 }); }
  }

  if (path === "profile") {
    const uiBaseUrl = getUiBaseUrl(request);
    return NextResponse.json({
      userId: user.id,
      username: user.username,
      name: user.name,
      firstName: user.firstName,
      lastName: user.lastName,
      bio: user.bio,
      timezone: user.timezone,
      email: user.email,
      isAdmin: user.isAdmin,
      image: normalizeAvatarUrl(user.image, uiBaseUrl),
    });
  }

  // Only what the header's title is, for the first paint of Settings and the Market (`page`: what the page is, shown on
  // a box nobody named).
  if (path === "header/title") {
    const [branding, wordartOverride] = await Promise.all([getBranding(), getUserWordartOverride(user.id)]);
    const title = resolveTitle(branding, wordartOverride);
    return NextResponse.json({
      branding: {
        site_name: title.name,
        site_name_style: title.style,
        site_name_drawn: await drawnHeaderTitle(title, (request.nextUrl.searchParams.get("page") ?? "").slice(0, 64)),
        logo_url: branding.site_name_style?.showHeaderLogo === true ? branding.logo_url : null,
      },
    });
  }

  if (path === "header/config") {
    const host = getPublicHost(request);
    const proto = getPublicProto(request);
    const uiBaseUrl = getUiBaseUrl(request);
    const avatarUrl = normalizeAvatarUrl(user.image, uiBaseUrl);
    const [branding, wordartOverride, appsData, drawerPrefs, settings, unreadCount, notifications] = await Promise.all([
      getBranding(),
      getUserWordartOverride(user.id),
      getUserAppsWithConfig(user.id),
      getDrawerPrefs(user.id),
      getUserSettings(user.id),
      getUnreadCount(user.id),
      getUserNotifications(user.id, 20),
    ]);

    const title = resolveTitle(branding, wordartOverride);
    return NextResponse.json({
      branding: {
        site_name: title.name,
        site_name_style: title.style,
        site_name_drawn: await drawnHeaderTitle(title, ""),
        logo_url: branding.site_name_style?.showHeaderLogo === true ? branding.logo_url : null,
        favicon_url: branding.favicon_url,
        accent_color: branding.accent_color,
      },
      navigation: {
        home_url: "/",
        apps: appsData.apps.map((a) => drawerAppJson(a, { host, proto })),
        pins: appsData.pins,
      },
      drawer_prefs: drawerPrefs,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        email: user.email,
        is_admin: user.isAdmin,
        avatar_url: avatarUrl,
      },
      notifications: {
        unread_count: unreadCount,
        items: notifications.map((n) => ({
          id: n.id,
          type: n.type,
          title: n.title,
          message: n.message,
          appId: n.appId,
          read: n.read,
          createdAt: n.createdAt,
          action: shownAction(n.action),
        })),
      },
      theme: {
        mode: (settings.themeMode as string) ?? "system",
      },
      ui_base_url: uiBaseUrl,
    });
  }

  if (path === "notifications") {
    const notifications = await getUserNotifications(user.id, 20);
    const unreadCount = await getUnreadCount(user.id);
    return NextResponse.json({
      unread_count: unreadCount,
      notifications: notifications.map((n) => ({
        id: n.id,
        type: n.type,
        title: n.title,
        message: n.message,
        appId: n.appId,
        read: n.read,
        createdAt: n.createdAt,
        action: shownAction(n.action),
      })),
    });
  }

  if (path === "language") {
    const settings = await getUserSettings(user.id);
    const language = typeof settings.language === "string" && SUPPORTED_LOCALES.includes(settings.language)
      ? settings.language
      : null;
    const systemLanguage = await getSystemLanguage();
    return NextResponse.json({ language, systemLanguage, locale: resolvePreferredLocale(language, systemLanguage) }, { headers: { "Cache-Control": "private, no-store" } });
  }

  if (path === "wordart") {
    return NextResponse.json({ wordart: await getUserWordartOverride(user.id) });
  }

  if (path === "themes") {
    return NextResponse.json(await listThemes());
  }

  if (path === "themes/active") {
    const active = await getActiveThemePayload(user.id);
    if (!active) return NextResponse.json({ error: "No themes available" }, { status: 404 });
    return NextResponse.json(active);
  }

  if (path === "apps/drawer") {
    const data = await getUserAppsWithConfig(user.id);
    return NextResponse.json(drawerJson(data, { host: getPublicHost(request), proto: getPublicProto(request) }));
  }

  if (path === "apps/drawer/prefs") {
    return NextResponse.json(await getDrawerPrefs(user.id));
  }

  if (path === "pin/status") {
    const has_pin = await hasPIN(user.id);
    return NextResponse.json({
      has_pin,
      session_active: has_pin ? await hasActivePINSession(user.id) : false,
    });
  }

  if (path.startsWith("permissions/app/")) {
    const appId = idAfter(path, "permissions/app/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    const permissions = await getAppPermissions(user.id, appId);
    const { t } = await getUserTranslator(user.id);
    return NextResponse.json({
      app_id: appId,
      permissions: permissions.map((permission) => ({
        id: `${appId}:${permission.permission}`,
        appId,
        permission: permission.permission,
        descriptor: describePermission(permission.permission, t),
        granted: permission.granted,
        grantType: permission.grant_type,
        grantedAt: permission.granted_at,
      })),
    });
  }

  if (path.startsWith("apps/branding/user/")) {
    const appId = idAfter(path, "apps/branding/user/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    const data = await getUserAppsWithConfig(user.id);
    const app = data.apps.find((item) => item.id === appId);
    if (!app) return NextResponse.json({ error: "App not found" }, { status: 404 });
    return NextResponse.json({
      appId,
      brandingWordart: app.brandingWordart,
      headerDisplayMode: app.headerDisplayMode,
      customName: app.customName,
      customIconUrl: app.customIconUrl,
      originalName: app.name,
      originalIcon: app.icon,
      adminBrandingWordart: app.adminBrandingWordart,
      adminHeaderDisplayMode: app.adminHeaderDisplayMode,
    });
  }

  if (path.startsWith("apps/branding/server/")) {
    if (!auth.isAdmin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const appId = idAfter(path, "apps/branding/server/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    const data = await getUserAppsWithConfig(user.id);
    const app = data.apps.find((item) => item.id === appId);
    if (!app) return NextResponse.json({ error: "App not found" }, { status: 404 });
    return NextResponse.json({
      appId,
      brandingWordart: app.adminBrandingWordart,
      headerDisplayMode: app.adminHeaderDisplayMode,
      originalName: app.name,
      originalIcon: app.icon,
    });
  }

  if (path === "accounts") {
    return NextResponse.json({ oauthAccounts: [] });
  }

  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const auth = await getBridgeUser(request);
  if (auth.error) return auth.error;
  const path = (await context.params).path.join("/");
  if (path !== "profile") return NextResponse.json({ error: "Not found" }, { status: 404 });

  const body = await request.json();
  const patch: { firstName?: string | null; lastName?: string | null; bio?: string | null; timezone?: string | null } = {};
  if ("firstName" in body) patch.firstName = body.firstName || null;
  if ("lastName" in body) patch.lastName = body.lastName || null;
  if ("bio" in body) patch.bio = body.bio || null;
  if ("timezone" in body) patch.timezone = body.timezone || null;
  const updated = await updateUserProfile(auth.user.id, patch);
  return NextResponse.json(updated);
}

export async function PUT(request: NextRequest, context: RouteContext) {
  const auth = await getBridgeUser(request);
  if (auth.error) return auth.error;
  const { user, isAdmin } = auth;
  const path = (await context.params).path.join("/");
  const body = await request.json();

  if (path === "language") return setUserLanguage(user.id, body.language ?? null);

  if (path === "notifications") {
    await markAllNotificationsRead(user.id);
    return NextResponse.json({ success: true });
  }

  if (path.startsWith("notifications/")) {
    const notificationId = path.slice("notifications/".length);
    const updated = await markNotificationRead(notificationId, user.id);
    return updated
      ? NextResponse.json({ success: true, notification: updated })
      : NextResponse.json({ error: "Notification not found" }, { status: 404 });
  }

  if (path === "wordart") {
    if (!body.wordart || typeof body.wordart !== "object") return NextResponse.json({ error: "Invalid wordart data" }, { status: 400 });
    await saveUserWordartOverride(user.id, body.wordart);
    return NextResponse.json({ wordart: body.wordart });
  }

  if (path === "themes/active") {
    if (body.mode && !body.themeId) {
      if (!["dark", "light", "system"].includes(body.mode)) return NextResponse.json({ error: "Invalid mode" }, { status: 400 });
      await setUserSetting(user.id, ["themeMode"], body.mode);
      return NextResponse.json({ ok: true, mode: body.mode });
    }
    if (!body.themeId) return NextResponse.json({ error: "themeId or mode is required" }, { status: 400 });
    const pref = await setUserActiveTheme(user.id, body.themeId);
    if (!pref) return NextResponse.json({ error: "Theme not found" }, { status: 404 });
    const active = await getActiveThemePayload(user.id);
    return NextResponse.json(active);
  }

  if (path === "apps/drawer/prefs") {
    await saveDrawerPrefs(user.id, {
      columns: typeof body.columns === "number" ? Math.min(Math.max(body.columns, 2), 6) : undefined,
      iconScale: typeof body.iconScale === "number" ? Math.min(Math.max(body.iconScale, 0.5), 2) : undefined,
      maxHeight: typeof body.maxHeight === "number" ? Math.min(Math.max(body.maxHeight, 200), 800) : undefined,
    });
    return NextResponse.json(await getDrawerPrefs(user.id));
  }

  if (path.startsWith("apps/drawer/")) {
    const appId = idAfter(path, "apps/drawer/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    if (!isPlatformApp(appId) && !evaluateLocalAdmission(appId, user.identityId ?? "").allowed) {
      return NextResponse.json({ error: "app_access_denied" }, { status: 403 });
    }
    return NextResponse.json(await applyLegacyDrawerUpdate(user.id, appId, body));
  }

  if (path.startsWith("apps/branding/user/")) {
    const appId = idAfter(path, "apps/branding/user/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    await updateUserAppBranding(user.id, appId, {
      brandingWordart: body.brandingWordart,
      headerDisplayMode: body.headerDisplayMode,
      customName: body.customName,
      customIconUrl: body.customIconUrl,
    });
    return NextResponse.json({ ok: true });
  }

  if (path.startsWith("apps/branding/server/")) {
    if (!isAdmin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const appId = idAfter(path, "apps/branding/server/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    const row = await updateAppBranding(appId, {
      brandingWordart: body.brandingWordart,
      headerDisplayMode: body.headerDisplayMode,
    });
    if (!row) return NextResponse.json({ error: "App not found" }, { status: 404 });
    return NextResponse.json({ ok: true });
  }

  if (path === "themes") {
    if (!isAdmin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const theme = await createTheme({ name: body.name, colors: body.colors, createdBy: user.id });
    return NextResponse.json(theme, { status: 201 });
  }

  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

export async function POST(request: NextRequest, context: RouteContext) {
  const auth = await getBridgeUser(request);
  if (auth.error) return auth.error;
  const path = (await context.params).path.join("/");
  const body = await request.json().catch(() => ({}));

  if (path === "onboarding/complete" || path === "timeline/collection") {
    try {
      const timeline = await setTimelineCollection(auth.user.id, {
        enabled: body.enabled, expected_revision: body.expected_revision, request_id: body.request_id,
        complete: path === "onboarding/complete",
      });
      return NextResponse.json({ ...timeline, ...(path === "onboarding/complete" ? { completed: true } : {}) });
    } catch (error) {
      return NextResponse.json({ error: error instanceof TimelineCollectionError ? error.code : "Preference was not saved" }, { status: 409 });
    }
  }

  if (path === "apps/drawer/pin") {
    const target = parsePinTarget(body);
    if (!target) return NextResponse.json({ error: "app_id or bundle_id is required" }, { status: 400 });
    const pinned = await pinTarget(auth.user.id, target);
    if (!pinned) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ pinned });
  }

  if (path === "pin/create") {
    try {
      const result = await createPIN(auth.user.id, body.pin);
      return NextResponse.json({ success: true, session_id: result.sessionId });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to create PIN";
      return NextResponse.json({ error: message }, { status: 400 });
    }
  }

  if (path === "pin/change") {
    try {
      const success = await changePIN(auth.user.id, body.current_pin, body.new_pin);
      return NextResponse.json({ success }, { status: success ? 200 : 400 });
    } catch {
      return NextResponse.json({ error: "The encryption secret was not changed. Existing access is preserved." }, { status: 400 });
    }
  }

  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  const auth = await getBridgeUser(request);
  if (auth.error) return auth.error;
  const path = (await context.params).path.join("/");

  if (path === "wordart") {
    await deleteUserWordartOverride(auth.user.id);
    return NextResponse.json({ wordart: null });
  }

  if (path.startsWith("notifications/")) {
    const notificationId = path.slice("notifications/".length);
    await deleteNotification(notificationId, auth.user.id);
    return NextResponse.json({ success: true });
  }

  if (path.startsWith("permissions/app/")) {
    const appId = idAfter(path, "permissions/app/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    const body = await request.json().catch(() => ({}));
    if (body.permission) {
      await revokePermission(auth.user.id, appId, body.permission);
      return NextResponse.json({ success: true });
    }
    const permissions = await getAppPermissions(auth.user.id, appId);
    for (const permission of permissions) {
      await revokePermission(auth.user.id, appId, permission.permission);
    }
    return NextResponse.json({ success: true, revoked: permissions.length });
  }

  if (path.startsWith("apps/branding/user/")) {
    const appId = idAfter(path, "apps/branding/user/");
    if (appId === null) return NextResponse.json({ error: "Invalid app id" }, { status: 400 });
    await updateUserAppBranding(auth.user.id, appId, {
      brandingWordart: null,
      headerDisplayMode: null,
      customName: null,
      customIconUrl: null,
    });
    return NextResponse.json({ ok: true });
  }

  if (path === "pin/session") {
    await endPINSession(auth.user.id);
    return NextResponse.json({ success: true });
  }

  return NextResponse.json({ error: "Not found" }, { status: 404 });
}
