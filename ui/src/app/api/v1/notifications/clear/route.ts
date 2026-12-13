/**
 * POST /api/v1/notifications/clear — clear (delete) the person's notifications in bulk.
 *
 * Body: `{ ids: [...] }`, `{ app: <group> }` or `{ all: true }`, with an optional `before` (ISO time): only rows
 * created at or before it, so one that arrived while the person looked stays. Browser session only, like the list.
 * Answers `{ cleared: <count> }`.
 */

import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { bulkConditions, parseBulkBody } from "@/lib/notifications/bulk";
import { clearNotifications } from "@/lib/db/queries/notifications";

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = parseBulkBody(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const cleared = await clearNotifications(bulkConditions(session.userId, parsed.request));
  return NextResponse.json({ cleared });
}
