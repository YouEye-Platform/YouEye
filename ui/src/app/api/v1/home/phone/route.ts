/**
 * The phone's home layout
 *
 * GET    /api/v1/home/phone — the saved layout, or { layout: null } before the phone was arranged
 * PUT    /api/v1/home/phone — save a layout ({ version: 2, pages: [[{ key, row, col }]], sizes, hidden });
 *                            a version 1 layout (pages of keys) is still read, its tiles to be placed
 * DELETE /api/v1/home/phone — start over (the desktop home is not touched)
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getPhoneHome, savePhoneHome } from "@/lib/db/queries/settings";
import { parsePhoneHome } from "@/lib/phone-home";

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ layout: await getPhoneHome(session.userId) });
}

export async function PUT(request: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const layout = parsePhoneHome(await request.json().catch(() => null));
  if (!layout) return NextResponse.json({ error: "Not a home layout" }, { status: 400 });
  await savePhoneHome(session.userId, layout);
  return NextResponse.json({ layout });
}

export async function DELETE() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await savePhoneHome(session.userId, null);
  return NextResponse.json({ layout: null });
}
