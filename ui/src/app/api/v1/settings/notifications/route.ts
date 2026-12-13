/**
 * Which apps may notify the person.
 *
 * GET /api/v1/settings/notifications — `{ off: [<group>…], apps: [{ app, name, icon, accent_color, off }] }`: every
 *     app that may send (enabled apps whose manifest asks for `notifications:send`, apps the person let send, apps
 *     they have notifications from), each with its switch
 * PUT /api/v1/settings/notifications — `{ app: <group>, off: true|false }` flips one switch; `{ off: [<group>…] }`
 *     replaces the list. Answers the new `{ off }`.
 *
 * A turned-off app's own notifications are not stored (its POST answers 202 `{ delivered: false }`) and the ones
 * already stored are hidden until it is turned on again; YouEye's notices about it still come. Browser session only.
 */

import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getNotificationsOff, saveNotificationsOff, setNotificationGroupOff } from "@/lib/db/queries/settings";
import { getNotifyingAppSources } from "@/lib/db/queries/notifications";
import { normalizeOff, notifyingApps } from "@/lib/notifications/prefs";
import { notificationGroup, YOUEYE_GROUP } from "@/lib/notifications/surface";

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const [off, sources] = await Promise.all([getNotificationsOff(session.userId), getNotifyingAppSources(session.userId)]);
  return NextResponse.json({ off, apps: notifyingApps({ ...sources, off }) }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function PUT(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  }
  if (typeof body.app === "string" && typeof body.off === "boolean") {
    if (notificationGroup(body.app) === YOUEYE_GROUP) {
      return NextResponse.json({ error: "YouEye's own notifications cannot be turned off" }, { status: 400 });
    }
    return NextResponse.json({ off: await setNotificationGroupOff(session.userId, body.app, body.off) });
  }
  if (Array.isArray(body.off) && body.app === undefined) {
    if (!body.off.every((item) => typeof item === "string")) {
      return NextResponse.json({ error: "off must be a list of apps" }, { status: 400 });
    }
    const off = normalizeOff(body.off);
    await saveNotificationsOff(session.userId, off);
    return NextResponse.json({ off });
  }
  return NextResponse.json({ error: "Give { app, off: true|false } or { off: [apps] }" }, { status: 400 });
}
