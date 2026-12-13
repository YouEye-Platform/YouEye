/**
 * UI Bridge: the box's time zone
 *
 * PUT /api/ui-bridge/timezone  Body: { timezone: "Europe/Berlin" }
 * GET /api/ui-bridge/timezone  → { timezone: "Europe/Berlin" | null }
 *
 * The Control Panel hands over youeye.yaml's zone (what apps get as YOUEYE_TIMEZONE) at setup, at Repair and on every
 * change; the app gateway's platform answer gives it. One-way bridge: the UI never asks the Control Panel.
 *
 * Auth: X-UI-Bridge-Token (shared service token).
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { getSystemTimezone, setSystemTimezone } from "@/lib/db/queries/settings";
import { timezoneBridgePut } from "@/lib/platform-timezone";

export async function PUT(request: NextRequest) {
  const authorized = verifyBridgeToken(request);
  const body = authorized ? await request.json().catch(() => null) : null;
  const answer = await timezoneBridgePut(authorized, body, setSystemTimezone);
  return NextResponse.json(answer.body, { status: answer.status });
}

export async function GET(request: NextRequest) {
  if (!verifyBridgeToken(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json({ timezone: await getSystemTimezone() }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[ui-bridge/timezone] Error:", err);
    return NextResponse.json({ error: "Failed to read the time zone" }, { status: 500 });
  }
}
