/**
 * POST /api/v1/notifications/read — mark the person's notifications read in bulk (opening the menu, the phone's
 * sheet or the Notifications page reads what it shows).
 *
 * Body: `{ ids: [...] }`, `{ app: <group> }` or `{ all: true }`, with an optional `before` (ISO time): only rows
 * created at or before it, so one that arrived after the list was shown still counts as new. Browser session only.
 * Answers `{ read: <count>, unread_count: <what is left> }`.
 */

import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { bulkConditions, parseBulkBody } from "@/lib/notifications/bulk";
import { getUnreadCount, readNotifications } from "@/lib/db/queries/notifications";

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = parseBulkBody(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const read = await readNotifications(bulkConditions(session.userId, parsed.request));
  return NextResponse.json({ read, unread_count: await getUnreadCount(session.userId) });
}
