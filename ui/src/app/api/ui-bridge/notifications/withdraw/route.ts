/**
 * UI Bridge: withdraw notices the Control Panel sent (an away-from-home app that needed a sign-in is connected again).
 *
 * POST /api/ui-bridge/notifications/withdraw  Body: { items: [{ user_id, id }] }  → { withdrawn: n }
 *
 * Each notice goes only from its own person's list (a notice id with another person's id deletes nothing). At most 200
 * at once. Auth: X-UI-Bridge-Token (shared service token).
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { deleteNotification } from "@/lib/db/queries/notifications";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => null) as { items?: unknown } | null;
  const items = Array.isArray(body?.items) ? body.items : null;
  if (!items || items.length > 200 || !items.every((item) => item && typeof item === "object"
    && ID.test(String((item as Record<string, unknown>).id)) && ID.test(String((item as Record<string, unknown>).user_id)))) {
    return NextResponse.json({ error: "Send { items: [{ user_id, id }] }, at most 200" }, { status: 400 });
  }
  let withdrawn = 0;
  for (const item of items as Array<{ id: string; user_id: string }>) {
    try {
      await deleteNotification(item.id, item.user_id);
      withdrawn++;
    } catch (err) {
      console.error("[ui-bridge/notifications/withdraw] Error:", err);
      return NextResponse.json({ error: "Failed to withdraw the notices", withdrawn }, { status: 500 });
    }
  }
  return NextResponse.json({ withdrawn });
}
