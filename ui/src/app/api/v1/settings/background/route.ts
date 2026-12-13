/**
 * Background Settings API
 *
 * GET  /api/settings/background — Get current user's background preferences
 * PUT  /api/settings/background — Save background preferences (an unknown type is refused; Time of day
 *      colours are stored so an earlier release still reads them, background-config.ts savedBackground)
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import {
  getUserBackground,
  saveUserBackground,
} from "@/lib/db/queries/settings";
import { backgroundSaveProblem, normalizeBackground, savedBackground, type BackgroundType } from "@/components/backgrounds/background-config";
import { pruneWallpapers, wallpaperInUse } from "@/lib/wallpaper-upload";
import { wallpaperStore } from "@/lib/wallpaper-store";

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const bg = await getUserBackground(session.userId);
  return NextResponse.json(bg);
}

export async function PUT(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const problem = backgroundSaveProblem(body);
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 });
    }
    const { type, settings } = body as { type: BackgroundType; settings?: Record<string, unknown> };

    const saved = await saveUserBackground(
      session.userId,
      type,
      savedBackground(type, settings ?? {})
    );
    // Photos neither on the home now nor the newest upload go (an earlier photo the home showed).
    await pruneWallpapers(session.userId, wallpaperInUse(normalizeBackground(saved), session.userId), wallpaperStore(session.userId))
      .catch((error) => console.error("Removing old wallpaper photos failed:", error));
    return NextResponse.json(saved);
  } catch (error) {
    console.error("Background settings save error:", error);
    return NextResponse.json(
      { error: "Invalid background data" },
      { status: 400 }
    );
  }
}
