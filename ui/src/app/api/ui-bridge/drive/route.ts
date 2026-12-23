/**
 * UI Bridge: Drive's pages
 *
 * PUT /api/ui-bridge/drive  Body: { origin: "https://drive.<domain>" | null, subjects: [YouEye ID subjects], key_sha256 }
 *
 * The Control Panel's Drive keeper tells the dashboard after each pass whether Drive's pages are set up, who may use
 * them, and the hash of the key Drive's own server asks for a person's header with (`lib/drive-pages.ts`). The
 * dashboard's drawer, Drive widget and header config follow it. One-way bridge: the UI never asks the Control Panel.
 *
 * Auth: X-UI-Bridge-Token (shared service token).
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { parseDrivePagesPush } from "@/lib/drive-pages";
import { setDrivePages } from "@/lib/db/queries/drive-pages";

export const dynamic = "force-dynamic";

export async function PUT(request: NextRequest) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = parseDrivePagesPush(await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  try {
    await setDrivePages(parsed.pages);
    return NextResponse.json({ drive: parsed.pages ? "set-up" : "none" }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[ui-bridge/drive] Error:", err);
    return NextResponse.json({ error: "Failed to save Drive's pages" }, { status: 500 });
  }
}
