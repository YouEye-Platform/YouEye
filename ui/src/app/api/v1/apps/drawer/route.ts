/**
 * App Drawer API
 *
 * GET /api/v1/apps/drawer — the person's apps (All apps order and folders), their drawer pins and, for an empty
 * drawer, up to four suggestions. Field meanings: `lib/apps/drawer-json.ts`.
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getUserAppsWithConfig } from "@/lib/db/queries/apps";
import { drawerJson } from "@/lib/apps/drawer-json";

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const data = await getUserAppsWithConfig(session.userId);
  return NextResponse.json(drawerJson(data, { host: request.headers.get("host") ?? "" }), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
