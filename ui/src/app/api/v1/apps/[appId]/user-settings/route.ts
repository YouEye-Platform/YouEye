/**
 * Generic App User-Settings API
 *
 * GET  /api/apps/:appId/user-settings — Read app-specific settings for a user
 * PUT  /api/apps/:appId/user-settings — Write app-specific settings for a user
 *
 * Settings are stored in the user_settings table JSONB column,
 * namespaced by app ID. Apps can only read/write their own namespace.
 *
 * Example storage:
 * {
 *   "background": { "type": "solid", "settings": {} },
 *   "ye-wiki": { "language": "de" },
 *   "ye-search": {}
 * }
 *
 * Authentication:
 * - Session cookie for browser requests
 * - X-YouEye-App + X-YouEye-User headers for service-to-service
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { resolveServiceAuth } from "@/lib/auth/service";
import { permissionAppMatches } from "@/lib/permissions/approval";
import { DASHBOARD_SETTINGS_KEYS, getUserSettings, setUserSetting } from "@/lib/db/queries/settings";

interface RouteContext {
  params: Promise<{ appId: string }>;
}

/**
 * Resolve the user from session or service-to-service headers.
 * Also validates the calling app matches the requested appId for service auth.
 */
async function resolveUser(
  request: NextRequest,
  appId: string
): Promise<{ userId: string } | null> {
  // Try session auth first
  const session = await getSession({ allowAppOrigin: true });
  if (session) {
    if (session.actingAppId && !permissionAppMatches(session.actingAppId, appId)) return null;
    const { evaluateLocalAdmission } = await import('@/lib/admission/store');
    if (!evaluateLocalAdmission(appId, session.identityId).allowed) return null;
    return { userId: session.userId };
  }

  // Try service-to-service auth
  const serviceUser = await resolveServiceAuth(request);
  if (serviceUser && serviceUser.appId === appId) {
    return { userId: serviceUser.id };
  }

  return null;
}

/** GET — Read app-specific settings */
export async function GET(request: NextRequest, context: RouteContext) {
  const { appId } = await context.params;
  const settingsAppId = appId;

  const user = await resolveUser(request, settingsAppId);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const allSettings = await getUserSettings(user.userId);
  const appSettings =
    (allSettings[settingsAppId] as Record<string, unknown>) ?? {};

  return NextResponse.json({ settings: appSettings });
}

/** PUT — Write app-specific settings */
export async function PUT(request: NextRequest, context: RouteContext) {
  const { appId } = await context.params;
  const settingsAppId = appId;

  const user = await resolveUser(request, settingsAppId);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json();
  const newAppSettings = body.settings ?? body;

  if (typeof newAppSettings !== "object" || newAppSettings === null) {
    return NextResponse.json(
      { error: "Settings must be an object" },
      { status: 400 }
    );
  }

  // The app's own key is the app's id, beside the dashboard's own preferences: an id that is one of those is refused.
  if (DASHBOARD_SETTINGS_KEYS.has(settingsAppId)) {
    return NextResponse.json({ error: "This app's id is a name the dashboard uses for its own settings" }, { status: 400 });
  }

  // That app's key only; every other preference (and every other app's) is kept.
  await setUserSetting(user.userId, [settingsAppId], newAppSettings);

  return NextResponse.json({ ok: true, settings: newAppSettings });
}
