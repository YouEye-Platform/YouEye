/**
 * UI Bridge: apps' notifications, what the dashboard has (docs/app-notifications.md)
 *
 * GET  → { apps: [{ appId, revision, digest, waiting }], people }: the Control Panel's keeper publishes what differs.
 * PUT  { people: [{ id, username, email, admin }] }: the box's people from YouEye ID, to match the names in messages.
 *
 * Auth: X-UI-Bridge-Token (shared service token).
 */
import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { appNotifyState, saveNotifyDirectory } from "@/lib/db/queries/app-notify";
import { parseNotifyDirectory } from "../../../../../../shared/app-notify";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  return NextResponse.json(await appNotifyState(), { headers });
}

export async function PUT(request: NextRequest) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  const people = parseNotifyDirectory(await request.json().catch(() => null));
  if (!people) return NextResponse.json({ error: "Send { people: [{ id, username, email, admin }] }" }, { status: 400, headers });
  await saveNotifyDirectory(people);
  return NextResponse.json({ people: people.length }, { headers });
}
