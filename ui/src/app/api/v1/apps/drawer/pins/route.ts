/**
 * PUT /api/v1/apps/drawer/pins — replace the person's drawer: `{ pins: [{ kind: "app" | "folder", id }] }` in order.
 * Pinning or taking out one item sends the whole list too. Only apps the person may use and their own folders with
 * apps in them can be pinned; any other pin in the list is left out. Answers with the drawer as GET
 * /api/v1/apps/drawer does, so the client takes what was saved.
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getUserAppsWithConfig, setDrawerPins } from "@/lib/db/queries/apps";
import { drawerJson } from "@/lib/apps/drawer-json";
import { checkPins } from "@/lib/apps/pin-input";

export async function PUT(request: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json().catch(() => null);
  const current = await getUserAppsWithConfig(session.userId);
  const checked = checkPins(body?.pins, current);
  if ("error" in checked) return NextResponse.json({ error: checked.error }, { status: checked.status });

  await setDrawerPins(session.userId, checked.pins, current);
  const data = await getUserAppsWithConfig(session.userId);
  return NextResponse.json(drawerJson(data, { host: request.headers.get("host") ?? "" }), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
