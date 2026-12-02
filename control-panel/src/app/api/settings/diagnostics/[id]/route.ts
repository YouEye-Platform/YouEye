/** Downloads the diagnostics report `POST /api/settings/diagnostics` built. Admin only. */
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/rbac";
import { SpineAPIError, spineClient } from "@/lib/spine/client";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const { id } = await params;
  if (!/^[0-9a-f]{32}$/.test(id)) return NextResponse.json({ error: "expired" }, { status: 404 });
  try {
    const { data, fileName } = await spineClient.supportReportFile(id);
    return new NextResponse(new Uint8Array(data), {
      headers: {
        "Content-Type": "application/gzip",
        "Content-Length": String(data.length),
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof SpineAPIError && error.statusCode === 404) {
      return NextResponse.json({ error: "expired" }, { status: 404 });
    }
    console.error("[Diagnostics] report download failed:", error instanceof Error ? error.message : "unknown error");
    return NextResponse.json({ error: "failed" }, { status: 502 });
  }
}
