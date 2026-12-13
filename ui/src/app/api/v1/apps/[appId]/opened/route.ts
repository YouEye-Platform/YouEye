/**
 * POST /api/v1/apps/<id>/opened — the person opened an app (from the drawer, All apps, the phone home or search).
 *
 * Counts the open (an empty drawer suggests the apps the household opens most) and clears the app's New dot.
 * Sent with navigator.sendBeacon from the dashboard's own pages, so only the dashboard's origin may call it.
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { db, ensureSchema } from "@/db";
import { apps } from "@/db/schema";
import { eq } from "drizzle-orm";
import { evaluateLocalAdmission } from "@/lib/admission/store";
import { isPlatformApp, recordAppOpen } from "@/lib/db/queries/apps";
import { isSameOriginRequest } from "../../../../../../../../shared/same-origin";

export async function POST(request: NextRequest, { params }: { params: Promise<{ appId: string }> }) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { appId } = await params;
  if (!isPlatformApp(appId)) {
    await ensureSchema();
    const [app] = await db.select({ id: apps.id, enabled: apps.enabled }).from(apps).where(eq(apps.id, appId)).limit(1);
    if (!app || app.enabled === false) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!evaluateLocalAdmission(appId, session.identityId).allowed) {
      return NextResponse.json({ error: "app_access_denied" }, { status: 403 });
    }
  }

  const count = await recordAppOpen(session.userId, appId);
  return NextResponse.json({ ok: true, count });
}
