import { getUserTranslator } from "@/i18n/user-translator";
/**
 * UI Bridge — App launch permission preview/grant endpoint.
 *
 * Called by Control Panel's identity provider authorize page so the first-launch
 * identity consent can show runtime app permissions without CP owning them.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { getApp } from "@/lib/db/queries/app-management";
import { getUserAppsWithConfig } from "@/lib/db/queries/apps";
import { denyPermission, getPermissionDecision, grantPermission } from "@/lib/db/queries/permissions";
import { findUserByIdentityId, ensureBridgeUser } from "@/lib/db/queries/users";
import { evaluateLocalAdmission } from '@/lib/admission/store';
import { describePermission } from "@/lib/permissions/descriptors";
import { normalizeAppSurfaces } from "@/lib/surfaces/normalize";
import { collectInternetPermissions } from "@/lib/internet/scopes";
import type { SiteNameStyle } from "@/lib/db/queries/branding";
import { siteNameStyleToCSS } from "@/lib/site-name-utils";
import { CHARACTER_SHAPE_PRESETS } from "@/lib/wordart-presets";

function validateToken(request: NextRequest): boolean {
  return verifyBridgeToken(request);
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function collectManifestPermissions(manifest: Record<string, unknown> | null): string[] {
  const permissions = new Set<string>();
  // Native header integration exposes the acting user's profile. It requires
  // the existing independent runtime consent, including on older installations.
  if (manifest?.integration === 'native') permissions.add('profile:read');
  for (const permission of stringArray(manifest?.permissions)) {
    permissions.add(permission);
  }
  for (const surface of normalizeAppSurfaces(manifest)) {
    for (const permission of surface.permissions) {
      permissions.add(permission);
    }
  }
  for (const permission of collectInternetPermissions(manifest)) {
    permissions.add(permission);
  }
  return [...permissions];
}

function collectConnectionPermissions(connections: Record<string, unknown> | null): string[] {
  const available = Array.isArray(connections?.available) ? connections.available : [];
  const permissions = new Set<string>();
  for (const item of available) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    // `active: false`: an admin disconnected it, so no permission of a person opens it.
    if (record.installed !== true || record.active === false) continue;
    if (typeof record.appId !== "string" || record.appId.length === 0) continue;
    permissions.add(`connection:${record.appId.replace(/^app-/, "").replace(/^ye-/, "")}`);
  }
  return [...permissions];
}

async function permissionState(userId: string, appId: string) {
  const { t } = await getUserTranslator(userId);
  const app = await getApp(appId);
  if (!app) {
    return { error: NextResponse.json({ error: `App "${appId}" not found` }, { status: 404 }) };
  }

  const manifest = (app.manifest as Record<string, unknown> | null) ?? null;
  const connections = (app.connections as Record<string, unknown> | null) ?? null;
  const required = Array.from(new Set([
    ...collectManifestPermissions(manifest),
    ...collectConnectionPermissions(connections),
  ])).sort();

  const checks = await Promise.all(required.map(async (permission) => ({
    permission,
    decision: await getPermissionDecision(userId, appId, permission),
  })));
  const missing = checks.filter((check) => check.decision === null).map((check) => check.permission);
  const denied = checks.filter((check) => check.decision === false).map((check) => check.permission);

  return {
    appId,
    required,
    missing,
    permissions: missing.map((permission) => describePermission(permission, t)),
    granted: checks.filter((check) => check.decision === true).map((check) => describePermission(check.permission, t)),
    denied: denied.map((permission) => describePermission(permission, t)),
  };
}

async function resolveUiUser(input: {
  identityUserId?: string;
  username?: string;
  email?: string;
}) {
  if (input.identityUserId) {
    const user = await findUserByIdentityId(input.identityUserId);
    if (user) return user;
    if (input.username) return ensureBridgeUser(input.username, input.identityUserId);
  }
  return null;
}

function uiBaseUrl(): string {
  return process.env.UI_EXTERNAL_URL || process.env.BASE_URL || process.env.NEXTAUTH_URL || "";
}

function publicUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.startsWith("http://") || value.startsWith("https://") || value.startsWith("data:")) return value;
  if (value.startsWith("/")) {
    const base = uiBaseUrl();
    return base ? `${base}${value}` : null;
  }
  return null;
}

function normalizeAppId(value: string): string {
  return value.replace(/^youeye-app-/, "").replace(/^ye-/, "");
}

async function consentDisplay(user: NonNullable<Awaited<ReturnType<typeof resolveUiUser>>>, appId: string) {
  const { apps } = await getUserAppsWithConfig(user.id);
  const app = apps.find((candidate) => normalizeAppId(candidate.id) === normalizeAppId(appId));
  const displayIcon = app?.customIconUrl ?? app?.icon ?? null;
  const brandingWordart = app?.brandingWordart as SiteNameStyle | null | undefined;
  let brandingCss: Record<string, string | number | undefined> | null = null;
  let brandingFontUrl: string | null = null;
  let brandingCssChars: string[] | null = null;
  if (brandingWordart) {
    const { css, fontUrl } = siteNameStyleToCSS(brandingWordart);
    brandingCss = css;
    brandingFontUrl = fontUrl ? (publicUrl(fontUrl) ?? fontUrl) : null;
    if (brandingWordart.charShapeId) {
      const shape = CHARACTER_SHAPE_PRESETS.find((preset) => preset.id === brandingWordart.charShapeId);
      if (shape) {
        const intensity = brandingWordart.charShapeIntensity ?? 1;
        brandingCssChars = Array.from({ length: 30 }, (_, i) => shape.charTransform(i, 30, intensity));
      }
    }
  }

  const { locale } = await getUserTranslator(user.id);
  return {
    locale,
    app: {
      id: app?.id ?? appId,
      name: app?.customName ?? app?.name ?? appId,
      icon: displayIcon,
      // A data URL is in `icon` already.
      icon_url: displayIcon?.startsWith("data:") ? null : publicUrl(displayIcon),
      // A picture the person chose is not checked for the dark theme: it gets the light tile there.
      icon_dark: app?.customIconUrl ? "tile" : app?.iconDark ?? null,
      category: app?.category ?? null,
      header_display_mode: app?.headerDisplayMode ?? "logo-text",
      branding_css: brandingCss,
      branding_font_url: brandingFontUrl,
      branding_css_chars: brandingCssChars,
      has_branding_override: Boolean(brandingWordart),
    },
    user: {
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      avatar_url: publicUrl(user.image),
      avatar_path: user.image,
    },
  };
}

export async function POST(request: NextRequest) {
  if (!validateToken(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const appId = typeof body.appId === "string" ? body.appId.replace(/^ye-/, "") : "";
  const identityUserId = typeof body.identityUserId === "string"
    ? body.identityUserId
    : typeof body.userId === "string"
      ? body.userId
      : "";
  const username = typeof body.username === "string" ? body.username : "";
  const email = typeof body.email === "string" ? body.email : "";
  const selected = stringArray(body.grantPermissions);
  const denyUnselected = body.denyUnselected === true;

  if (!appId || (!identityUserId && !username && !email)) {
    return NextResponse.json({ error: "appId and a user identity are required" }, { status: 400 });
  }

  const user = await resolveUiUser({ identityUserId, username, email });
  if (!identityUserId || !evaluateLocalAdmission(appId, identityUserId).allowed) {
    return NextResponse.json({ error: 'app_access_denied' }, { status: 403 });
  }
  if (!user) {
    return NextResponse.json({ error: "User not found in UI database" }, { status: 404 });
  }
  const userId = user.id;

  const { t } = await getUserTranslator(userId);
  const before = await permissionState(userId, appId);
  if ("error" in before) return before.error;

  const allowed = new Set(before.missing);
  const toGrant = selected.filter((permission) => allowed.has(permission));
  const selectedSet = new Set(toGrant);
  const toDeny = denyUnselected
    ? before.missing.filter((permission) => !selectedSet.has(permission))
    : [];
  for (const permission of toGrant) {
    await grantPermission(userId, appId, permission, "persistent", "youeye-id-consent");
  }
  for (const permission of toDeny) {
    await denyPermission(userId, appId, permission, "youeye-id-consent");
  }

  const after = toGrant.length > 0 || toDeny.length > 0 ? await permissionState(userId, appId) : before;
  if ("error" in after) return after.error;

  return NextResponse.json({
    success: true,
    app_id: appId,
    required_permissions: after.required.map((permission) => describePermission(permission, t)),
    missing_permissions: after.missing,
    permissions: after.permissions,
    granted_permissions: after.granted,
    denied_permissions: after.denied,
    display: await consentDisplay(user, appId),
  });
}
