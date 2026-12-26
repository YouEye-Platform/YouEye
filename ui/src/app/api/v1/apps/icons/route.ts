/**
 * App icons API (Control Panel bridge only)
 *
 * POST: the installed apps' icons as their market has them now, in one call (docs/home.md, "App icons").
 * `{ apps: [{ id, icon?, icon_dark? }] }`: `icon` a data URL, `icon_dark` a data URL, "tile" (the icon on a light tile
 * in dark mode) or null (the icon as it is). A key left out keeps what is stored, an app this dashboard doesn't have is
 * passed over, and only what changed is written.
 */

import { NextResponse } from "next/server";
import { getBridgeToken } from "@/lib/admin/bridge-client";
import { authorizeCredentialBridge } from "@/lib/auth/app-credential-readiness";
import { updateAppIcons, type AppIconsUpdate } from "@/lib/db/queries/app-management";
import { isCanonicalAppId } from "../../../../../../../shared/app-service-credential";

/** 512 KB of picture, as a data URL. */
const ICON_MAX = 1024 * 1024;
const PICTURE = /^data:image\/(png|svg\+xml|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const APPS_MAX = 1000;

const isPicture = (value: unknown): value is string => typeof value === "string" && value.length <= ICON_MAX && PICTURE.test(value);

/** One app's icons, or null when the entry is none this dashboard can store. */
function parseUpdate(value: unknown): AppIconsUpdate | null {
  if (!value || typeof value !== "object") return null;
  const { id, icon, icon_dark: iconDark } = value as Record<string, unknown>;
  if (typeof id !== "string" || !isCanonicalAppId(id)) return null;
  if (icon !== undefined && !isPicture(icon)) return null;
  if (iconDark !== undefined && iconDark !== null && iconDark !== "tile" && !isPicture(iconDark)) return null;
  return { id, ...(icon !== undefined ? { icon } : {}), ...(iconDark !== undefined ? { iconDark } : {}) };
}

export async function POST(request: Request) {
  if (!authorizeCredentialBridge(request, getBridgeToken())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = await request.json().catch(() => null) as { apps?: unknown } | null;
  if (!Array.isArray(body?.apps) || body.apps.length > APPS_MAX) {
    return NextResponse.json({ error: "apps must be a list" }, { status: 400 });
  }
  const updates = body.apps.map(parseUpdate).filter((update): update is AppIconsUpdate => update !== null);
  const changed = await updateAppIcons(updates);
  return NextResponse.json({ changed });
}
