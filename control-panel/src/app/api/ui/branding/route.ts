import { NextRequest, NextResponse } from "next/server";
import { readFileSync } from "fs";
import { CONTAINER_DOMAIN } from "@/lib/market/constants";
import { getSession } from "@/lib/auth/session";

const TOKEN_FILE_PATH = "/etc/youeye/ui-bridge-token";
const UI_BASE = `http://youeye-ui.${CONTAINER_DOMAIN}:3000`;

let cachedToken: string | null = null;

function getBridgeToken(): string | null {
  if (cachedToken) return cachedToken;
  try {
    cachedToken = readFileSync(TOKEN_FILE_PATH, "utf-8").trim();
    return cachedToken;
  } catch {
    return null;
  }
}

export async function GET() {
  const token = getBridgeToken();
  if (!token) return NextResponse.json({ error: "Bridge token unavailable" }, { status: 500 });

  try {
    const res = await fetch(`${UI_BASE}/api/ui-bridge/branding`, {
      headers: { "X-UI-Bridge-Token": token },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return NextResponse.json({ error: "UI bridge error" }, { status: res.status });
    return NextResponse.json(await res.json(), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "UI unreachable" }, { status: 502 });
  }
}

/**
 * Title Studio's save (Settings → General → Title, and the branding page the dashboard opens). A new server name
 * renames the server everywhere (`youeye.yaml`, YouEye ID, the apps, the CLI), then the dashboard; anything else is
 * the dashboard's alone (`saveServerBranding`, lib/ui/server-name.ts). Answers with the dashboard's branding.
 */
export async function PUT(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: "Admin access required" }, { status: 403 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid branding data" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid branding data" }, { status: 400 });
  }
  const { saveServerBranding, ServerNameError } = await import("@/lib/ui/server-name");
  const { UIBridgeError } = await import("@/lib/ui/site-name");
  try {
    const { branding } = await saveServerBranding(body as Record<string, unknown>);
    return NextResponse.json(branding);
  } catch (error) {
    if (error instanceof ServerNameError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof UIBridgeError) {
      // The dashboard's refusal (409: the design changed meanwhile; 400: a design it cannot take) is the caller's.
      const status = error.status >= 400 && error.status < 500 ? error.status : 502;
      return NextResponse.json({ error: status === 502 ? "UI unreachable" : "UI bridge error" }, { status });
    }
    console.error("[branding] The server name could not be saved:", error);
    return NextResponse.json({ error: "The server name could not be saved" }, { status: 500 });
  }
}
