/**
 * Single App Config API
 *
 * PUT /api/v1/apps/drawer/[appId] — the person's name and icon for an app, and (v1) whether it is pinned in their
 * drawer and where: `lib/apps/legacy-drawer-update.ts`.
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { isPlatformApp } from "@/lib/db/queries/apps";
import { applyLegacyDrawerUpdate } from "@/lib/apps/legacy-drawer-update";
import { evaluateLocalAdmission } from '@/lib/admission/store';

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ appId: string }> }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { appId } = await params;
    if (!isPlatformApp(appId) && !evaluateLocalAdmission(appId, session.identityId).allowed) {
      return NextResponse.json({ error: 'app_access_denied' }, { status: 403 });
    }
    const body = await request.json();
    const updated = await applyLegacyDrawerUpdate(session.userId, appId, body);
    return NextResponse.json(updated);
  } catch {
    return NextResponse.json(
      { error: "Invalid app config data" },
      { status: 400 }
    );
  }
}
