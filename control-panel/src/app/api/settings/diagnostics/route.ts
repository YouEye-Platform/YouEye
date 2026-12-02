/**
 * Diagnostics report: POST builds one through Spine and answers its preview; the file itself is downloaded
 * from `/api/settings/diagnostics/<id>`. Admin only, with CSRF: the report describes the whole server. Nothing is
 * sent anywhere; the admin downloads the file and chooses whether to send it.
 */
import { NextResponse } from "next/server";
import { requireAdminCsrf } from "@/lib/auth/rbac";
import { SpineAPIError, spineClient } from "@/lib/spine/client";

export async function POST(request: Request) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  try {
    return NextResponse.json(await spineClient.buildSupportReport(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof SpineAPIError && error.statusCode === 409) {
      return NextResponse.json({ error: "busy" }, { status: 409 });
    }
    if (error instanceof SpineAPIError && error.statusCode === 404) {
      // A Spine older than this Control Panel (during an update) has no report endpoint.
      return NextResponse.json({ error: "unavailable" }, { status: 503 });
    }
    console.error("[Diagnostics] report build failed:", error instanceof Error ? error.message : "unknown error");
    return NextResponse.json({ error: "failed" }, { status: 502 });
  }
}
