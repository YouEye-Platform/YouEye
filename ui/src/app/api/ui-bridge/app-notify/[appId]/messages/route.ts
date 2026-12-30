/**
 * UI Bridge: messages of an app the Control Panel has to sort (docs/app-notifications.md)
 *
 * GET: messages about an item of the app that wait until it was asked who may see that item.
 * POST { deliver: [{ key, people, title, message, link }], done: [waiting ids] }: messages for these people, each stored
 * once per key, and the waiting ones that are done with. 503: no current list of who may open the app; try again.
 *
 * Auth: X-UI-Bridge-Token (shared service token).
 */
import { NextRequest, NextResponse } from "next/server";
import { verifyBridgeToken } from "@/lib/admin/bridge-client";
import { admissionLeases } from "@/lib/admission/store";
import { appNotifyEnabled, dropWaiting, storeAppNotice, waitingNotices } from "@/lib/db/queries/app-notify";
import { deliverNotices } from "@/lib/notify/deliver";
import { notifyAppFacts } from "@/lib/notify/deps";
import { isNotifyAppId, parseNoticeDeliveries } from "../../../../../../../../shared/app-notify";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
type Context = { params: Promise<{ appId: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  const { appId } = await params;
  if (!isNotifyAppId(appId)) return NextResponse.json({ error: "Not an app id" }, { status: 400, headers });
  return NextResponse.json({ messages: await waitingNotices(appId) }, { headers });
}

export async function POST(request: NextRequest, { params }: Context) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
  const { appId } = await params;
  const batch = parseNoticeDeliveries(await request.json().catch(() => null));
  if (!isNotifyAppId(appId) || !batch) return NextResponse.json({ error: "Send { deliver: [{ key, people, title, message, link }], done: [ids] }" }, { status: 400, headers });
  const result = await deliverNotices(appId, batch, {
    enabled: appNotifyEnabled, admission: (id) => admissionLeases.snapshot(id), app: notifyAppFacts, store: storeAppNotice, drop: dropWaiting,
  });
  if ("stored" in result) return NextResponse.json(result, { headers });
  return result.refused === "off" ? NextResponse.json({ error: "Notifications from this app are off" }, { status: 409, headers })
    : NextResponse.json({ error: "Who may open the app is not known yet" }, { status: 503, headers: { ...headers, "Retry-After": "20" } });
}
