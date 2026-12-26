import { prepareDesign, renderSvg } from "@youeye/branding/server";
import { join } from "node:path";
import { getUserTranslator } from "@/i18n/user-translator";
/**
 * Header Config API
 *
 * GET /api/header/config — Returns full header configuration
 * Used by native apps and YE-UI itself for consistent header rendering.
 * Includes branding, navigation, user info, notifications, and theme.
 *
 * Authentication:
 * - Session cookie (ye-ui-session) for browser requests
 * - X-YouEye-App + X-YouEye-User headers for service-to-service (Incus internal)
 * - Drive's own server: X-YouEye-App: drive with Drive's key (`lib/drive-pages.ts`), for a person on the Drive list
 *   only; it gets that person's header without the app list. Every other Drive call gets 403.
 */

import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

import { getSession } from "@/lib/auth";
import { getBranding } from "@/lib/db/queries/branding";
import type { SiteNameStyle } from "@/lib/db/queries/branding";
import { getUnreadCount } from "@/lib/db/queries/notifications";
import { connectPageUrl, opensConnectPage } from "@/lib/apps/connect";
import { getUserAppsWithConfig } from "@/lib/db/queries/apps";
import { getUserActiveTheme, getDefaultTheme } from "@/lib/db/queries/themes";
import { generateCompactCSS } from "@/lib/themes/css-generator";
import { getUserSettings, getDrawerPrefs, getNotificationsOff } from "@/lib/db/queries/settings";
import { resolveServiceAuth } from "@/lib/auth/service";
import { siteNameStyleToCSS } from "@/lib/site-name-utils";
import { CHARACTER_SHAPE_PRESETS } from "@/lib/wordart-presets";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { checkPermission } from '@/lib/db/queries/permissions';
import { resolveTitle } from "@youeye/branding/appearance";
import { drawnHeaderTitle } from "@/lib/drawn-title";
import { claimsDrive, driveCaller } from "@/lib/drive-pages";
import { getDrivePages } from "@/lib/db/queries/drive-pages";

/** The person a call from Drive's server is for, or null (refused: 403). */
async function driveUser(request: NextRequest) {
  const caller = driveCaller(request.headers, await getDrivePages().catch(() => null));
  if (!caller) return null;
  const [user] = await db.select({ id: users.id, username: users.username, name: users.name, email: users.email })
    .from(users).where(eq(users.identityId, caller.subject)).limit(1);
  return user ?? null;
}

export async function GET(request: NextRequest) {
  // Try session auth first, fall back to service-to-service headers
  let userId: string | null = null;
  let username = "";
  let name = "";
  let email = "";
  let isAdmin = false;

  // Drive's own server: its key and a person on the Drive list, nothing else (it is no app and has no permissions).
  const driveCall = claimsDrive(request.headers);
  const session = driveCall ? null : await getSession({ allowAppOrigin: true });
  if (driveCall) {
    const user = await driveUser(request);
    if (!user) return NextResponse.json({ error: "Drive's key and a person who may use Drive required" }, { status: 403 });
    userId = user.id;
    username = user.username ?? "";
    name = user.name ?? user.username ?? "";
    email = user.email ?? "";
  } else if (session) {
    if (session.actingAppId && !await checkPermission(session.userId, session.actingAppId, 'profile:read')) {
      return NextResponse.json({ error: 'profile:read permission required' }, { status: 403 });
    }
    userId = session.userId;
    username = session.username;
    name = session.name ?? session.username;
    email = session.email;
    isAdmin = session.isAdmin;
  } else {
    // Try service-to-service auth
    const serviceUser = await resolveServiceAuth(request);
    if (serviceUser) {
      const appId = (request.headers.get('x-youeye-app') || '').replace(/^ye-/, '');
      if (!await checkPermission(serviceUser.id, appId, 'profile:read')) {
        return NextResponse.json({ error: 'profile:read permission required' }, { status: 403 });
      }
      userId = serviceUser.id;
      username = serviceUser.username;
      name = serviceUser.name;
      email = serviceUser.email;
      isAdmin = serviceUser.isAdmin;
    }
  }

  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (session?.actingAppId && !await checkPermission(session.userId, session.actingAppId, 'profile:read')) {
    return NextResponse.json({ error: 'profile:read permission required' }, { status: 403 });
  }

  const [branding, unreadCount, appsData, activeThemeData, userSettingsData, userProfileRow, drawerPrefs] =
    await Promise.all([
      getBranding(),
      // Drive's bell counts as its refresh does (GET /api/v1/notifications), without the groups the person switched off.
      driveCall ? getNotificationsOff(userId).then(off => getUnreadCount(userId!, off)) : getUnreadCount(userId),
      driveCall ? { apps: [], pins: [] } : getUserAppsWithConfig(userId),
      getUserActiveTheme(userId),
      getUserSettings(userId),
      db.select({ image: users.image, identityId: users.identityId }).from(users).where(eq(users.id, userId)).limit(1),
      getDrawerPrefs(userId),
    ]);

  // Derive base domain for subdomain app URLs.
  // Service-to-service calls arrive on the internal Incus hostname (e.g. youeye-ui.youeye:3000),
  // so use the configured external URL instead when the request comes from a native app.
  const uiExternalUrl = process.env.UI_EXTERNAL_URL || process.env.BASE_URL || process.env.NEXTAUTH_URL || "";
  const isServiceCall = !!request.headers.get("x-youeye-app");
  let baseDomain: string;
  if (isServiceCall && uiExternalUrl) {
    try {
      baseDomain = new URL(uiExternalUrl).hostname;
    } catch {
      baseDomain = (request.headers.get("host") ?? "").replace(/:\d+$/, "");
    }
  } else {
    baseDomain = (request.headers.get("host") ?? "").replace(/:\d+$/, "");
  }

  const apps = await Promise.all(appsData.apps.map(async (a) => {
    let url: string | null;
    if (opensConnectPage(a.manifest)) {
      url = connectPageUrl(a.id, `https://${baseDomain}`);
    } else if (a.subdomain) {
      const baseUrl = `https://${a.subdomain}.${baseDomain}`;
      url = a.ssoEntryUrl ? `${baseUrl}${a.ssoEntryUrl}` : baseUrl;
    } else {
      url = a.containerUrl;
    }

    // Pre-compute branding CSS for native apps
    let brandingCss: Record<string, unknown> | null = null;
    let brandingFontUrl: string | null = null;
    let brandingCssChars: string[] | null = null;
    const bw = a.brandingWordart as SiteNameStyle | null;
    if (bw) {
      const { css, fontUrl } = siteNameStyleToCSS(bw);
      brandingCss = css as unknown as Record<string, unknown>;
      brandingFontUrl = fontUrl;
      // Per-character shape transforms
      if (bw.charShapeId) {
        const shape = CHARACTER_SHAPE_PRESETS.find((p) => p.id === bw.charShapeId);
        if (shape) {
          const intensity = bw.charShapeIntensity ?? 1;
          // Pre-compute transforms for up to 30 chars
          brandingCssChars = Array.from({ length: 30 }, (_, i) =>
            shape.charTransform(i, 30, intensity)
          );
        }
      }
    }

    if (bw?.mytitle) {
      try {
        const design = await prepareDesign({ ...bw.mytitle, name: a.customName || a.name }, join(process.cwd(), "public/mytitle/fonts"));
        const svg = renderSvg(design, "light", "title", `app-${a.id}`, false, true);
        brandingCss = { display: "inline-block", width: "12rem", maxWidth: "40vw", height: "2rem", fontSize: 0,
          backgroundImage: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`, backgroundRepeat: "no-repeat", backgroundPosition: "center", backgroundSize: "contain" };
        brandingFontUrl = null; brandingCssChars = null;
      } catch { /* An unavailable appearance must not block the user's apps. */ }
    }
    return {
      id: a.id,
      name: a.name,
      custom_name: a.customName,
      icon: a.icon,
      icon_dark: a.iconDark,
      category: a.category,
      custom_icon_url: a.customIconUrl,
      url,
      // In the person's drawer, and its place there (else its place in All apps)
      order: a.pinned && a.pinPosition !== null ? a.pinPosition : a.displayOrder,
      status: a.status,
      visible: a.pinned,
      branding_wordart: bw,
      header_display_mode: a.headerDisplayMode,
      branding_css: brandingCss,
      branding_font_url: brandingFontUrl,
      branding_css_chars: brandingCssChars,
    };
  }));

  // Per-app "self" branding.
  // A native app (service call) can no longer see the full `apps` list (the
  // security fix, see below), which left its own logo/wordart unrendered. We
  // restore *only the requesting app's own* branding via `self`, so a shared
  // header can draw the app's logo without re-exposing the installed-app list.
  const requestingAppId = request.headers.get("x-youeye-app");
  const self = requestingAppId
    ? apps.find(
        (a) =>
          a.id === requestingAppId ||
          a.id === requestingAppId.replace(/^ye-/, "")
      ) ?? null
    : null;

  // Resolve theme — use user's active or default
  let themeResponse: {
    id?: string;
    name?: string;
    cssVariables?: string;
    mode: string;
  } = { mode: "system" };

  // Get mode from user settings
  const themeMode =
    (userSettingsData.themeMode as string) ?? "system";

  if (activeThemeData) {
    themeResponse = {
      id: activeThemeData.theme.id,
      name: activeThemeData.theme.name,
      cssVariables: generateCompactCSS(activeThemeData.theme.colors),
      mode: themeMode,
    };
  } else {
    const defaultTheme = await getDefaultTheme();
    if (defaultTheme) {
      themeResponse = {
        id: defaultTheme.id,
        name: defaultTheme.name,
        cssVariables: generateCompactCSS(defaultTheme.colors),
        mode: themeMode,
      };
    } else {
      themeResponse = { mode: themeMode };
    }
  }

  // Derive UI base URL from environment
  const uiBaseUrl = process.env.UI_EXTERNAL_URL || process.env.BASE_URL || process.env.NEXTAUTH_URL || "";

  const title = resolveTitle(branding, userSettingsData.wordartOverride as SiteNameStyle | undefined);
  const { locale, t } = await getUserTranslator(userId);
  return NextResponse.json({
    // Uses the already authorized acting user's settings, never a query user ID.
    locale,
    branding: {
      site_name: title.name,
      site_name_style: title.style,
      // Only the dashboard's own pages draw it; the apps' headers show their own names.
      ...(isServiceCall ? {} : { site_name_drawn: await drawnHeaderTitle(title, "") }),
      logo_url: branding.site_name_style?.showHeaderLogo === true ? branding.logo_url : null,
      favicon_url: branding.favicon_url,
      accent_color: branding.accent_color,
    },
    navigation: {
      home_url: "/",
      // The app-list security fix: native apps (service calls, identified by X-YouEye-App)
      // can no longer enumerate the user's installed apps. Only the UI's own
      // (non-service) header receives the list; native apps get the launcher as a
      // UI-served /embed/launcher iframe instead (Canvas's AppHeader degrades to an
      // empty drawer via `navigation?.apps ?? []` until apps adopt the iframe).
      ...(isServiceCall ? {} : { apps, pins: appsData.pins }),
      // Per-app self branding: always included for the
      // requesting native app so a shared header renders its own logo/wordart,
      // WITHOUT exposing the installed-app list. Null for the UI's own header
      // (which uses the instance wordmark from `branding.site_name_style`).
      ...(self ? { self } : {}),
    },
    user: {
      id: userId,
      identity_id: userProfileRow[0]?.identityId ?? null,
      app_data_user_id: userProfileRow[0]?.identityId ?? userId,
      name,
      username,
      email,
      is_admin: isAdmin,
      avatar_url: userProfileRow[0]?.image
        ? `${uiBaseUrl}${userProfileRow[0].image}`
        : null,
    },
    notifications: {
      unread_count: unreadCount,
      endpoint: "/api/v1/notifications",
    },
    settings_url: "/settings",
    ui_base_url: uiBaseUrl,
    theme: themeResponse,
    user_menu: {
      platform_items: [
        { key: "dashboard", label: t("m67b696468610"), icon: "LayoutDashboard", url: uiBaseUrl || "/" },
        { key: "timeline", label: t("m9dcff98e275f"), icon: "Clock", url: `${uiBaseUrl}/timeline` },
        { key: "notifications", label: t("m788011833a5a"), icon: "Bell", url: `${uiBaseUrl}/notifications` },
        { key: "settings", label: t("m74a883a037bc"), icon: "Settings", url: `${uiBaseUrl}/settings` },
      ],
      // If the request comes from a native app, include a deep link to its settings in YE-UI
      ...(isServiceCall && !driveCall && request.headers.get("x-youeye-app")
        ? {
            app_settings_url: `${uiBaseUrl}/settings/apps/${request.headers.get("x-youeye-app")}?tab=app-settings`,
          }
        : {}),
      logout_url: "/api/auth/logout",
    },
    drawer_prefs: drawerPrefs,
  }, { headers: { "Cache-Control": "private, no-store" } });
}
