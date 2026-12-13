/**
 * App Gateway — Platform Info
 *
 * GET /api/apps/v1/platform
 *
 * Returns platform metadata to authenticated apps.
 * Apps authenticate with Bearer token (validated by hash lookup).
 * This endpoint replaces the old Control Panel-hosted equivalent —
 * apps now talk to YE-UI, never to the Control Panel.
 */

import { youeyeVersion } from "@/lib/build-version";
import { NextResponse } from "next/server";
import { validateAppToken } from "@/lib/auth/app-token";
import { db, ensureSchema } from "@/db";
import { systemSettings } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getSystemLanguage, getSystemTimezone } from "@/lib/db/queries/settings";
import { platformTimezone } from "@/lib/platform-timezone";

async function getSystemSetting(key: string): Promise<unknown | null> {
  const [row] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, key));
  return row?.value ?? null;
}

export async function GET(request: Request) {
  const identity = await validateAppToken(request);
  if (!identity) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  await ensureSchema();

  const externalUrl = process.env.UI_EXTERNAL_URL || "https://localhost";
  const domain = externalUrl.replace(/^https?:\/\//, "");

  const version = youeyeVersion();

  // The box's language and time zone as the Control Panel handed them over through the UI bridge (the same as the
  // app's YOUEYE_LOCALE and YOUEYE_TIMEZONE); the dashboard container's own zone is never the box's.
  const [siteName, locale, timezone] = await Promise.all([
    getSystemSetting("site_name"),
    getSystemLanguage(),
    getSystemTimezone(),
  ]);

  return NextResponse.json({
    version,
    domain,
    locale,
    timezone: platformTimezone(timezone),
    site_name: (siteName as string) ?? "YouEye",
    container_domain: "youeye",
  });
}
