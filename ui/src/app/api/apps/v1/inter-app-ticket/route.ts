/**
 * POST /api/apps/v1/inter-app-ticket — an app redeems a one-use ticket the box sent with a request
 * (lib/inter-app-ticket.ts). Body: { ticket }. The app authenticates with its own credential (Bearer
 * token + X-YouEye-App); a ticket issued for another app, already used or expired is refused.
 * Answer: { user_id, request_type }, user_id being the person's YouEye ID subject.
 */

import { NextResponse } from "next/server";
import { validateAppToken } from "@/lib/auth/app-token";
import { redeemInterAppTicket } from "@/lib/inter-app-ticket";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const identity = await validateAppToken(request);
  if (!identity) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const claimed = request.headers.get("x-youeye-app");
  if (claimed && claimed !== identity.appId) {
    return NextResponse.json({ error: "App token does not match X-YouEye-App" }, { status: 403 });
  }
  let body: { ticket?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const grant = redeemInterAppTicket(body?.ticket, identity.appId);
  if (!grant) return NextResponse.json({ error: "invalid_ticket" }, { status: 403 });
  return NextResponse.json({ user_id: grant.identityId, request_type: grant.requestType });
}
