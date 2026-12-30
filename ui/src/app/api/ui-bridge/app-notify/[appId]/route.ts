/**
 * UI Bridge: one app's notifications (docs/app-notifications.md)
 *
 * POST: the app's projection (shared/app-notify.ts): on or off, who gets a message that names no person, and the
 * SHA-256 of each token. One that is not newer than the stored one: 409 { revision }.
 * DELETE: the app was removed.
 *
 * Auth: X-UI-Bridge-Token (shared service token).
 */
import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { applyAppNotify, removeAppNotify } from "@/lib/db/queries/app-notify";
import { isNotifyAppId, parseAppNotifyProjection } from "../../../../../../../shared/app-notify";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
type Context = { params: Promise<{ appId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  const projection = parseAppNotifyProjection(await request.json().catch(() => null));
  if (!projection || projection.appId !== (await params).appId) return NextResponse.json({ error: "Not a notification projection of this app" }, { status: 400, headers });
  const result = await applyAppNotify(projection);
  return result.applied ? NextResponse.json({ revision: projection.revision }, { headers })
    : NextResponse.json({ error: "A newer revision is stored", revision: result.revision }, { status: 409, headers });
}

export async function DELETE(request: NextRequest, { params }: Context) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  const { appId } = await params;
  if (!isNotifyAppId(appId)) return NextResponse.json({ error: "Not an app id" }, { status: 400, headers });
  await removeAppNotify(appId);
  return NextResponse.json({ removed: true }, { headers });
}
