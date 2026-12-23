/**
 * GET /api/v1/drive: where the signed-in person's Drive is, for the dashboard's Drive widget: Drive's address while
 * the Control Panel says Drive's pages are set up and the person may use them (`lib/drive-pages.ts`), else null. The
 * widget asks Drive itself for the space used (its own sign-in), so the dashboard never sees anything of the
 * person's files.
 */

import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { driveUrlFor } from "@/lib/drive-pages";
import { getDrivePages } from "@/lib/db/queries/drive-pages";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const pages = await getDrivePages().catch(() => null);
  return NextResponse.json({ url: driveUrlFor(pages, session.identityId) }, { headers: { "Cache-Control": "no-store" } });
}
