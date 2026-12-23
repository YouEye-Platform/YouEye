/**
 * Agent bridge: what youeye-api's tools read from the dashboard, for one person.
 *
 * GET /api/agent-bridge/apps          — the apps the person may open: id, name, address, status, version, category
 * GET /api/agent-bridge/notifications — the person's notifications, newest first (`limit` 1–50, `unread=1`), and how
 *                                       many are unread
 * GET /api/agent-bridge/timeline      — whether the person's timeline collects, whether its PIN is set, and how many
 *                                       entries each part holds. Never an entry here: they are encrypted with a key
 *                                       only the person's PIN makes (lib/crypto/pin-session.ts).
 * POST /api/agent-bridge/timeline/entries — the person's entries, for an agent they gave them to (docs/youeye-id.md,
 *                                       "Timeline entries for agents"): {access, filters} → {entries, total}
 * POST /api/agent-bridge/timeline/entry   — one entry: {access, id} → {entry} (404 when there is none)
 *   `access` is what YouEye ID gave youeye-api for this call (agents.timeline): the timeline key wrapped to the
 *   agent's seal key, and the seal key's private half from the agent's own credential. Unwrapped for this request
 *   only, never kept. 409 {stale: true}: it no longer opens the entries (a new PIN since).
 *
 * Auth: X-Agent-Bridge-Token (youeye-api's own key, not the Control Panel's bridge key). The person is
 * X-YouEye-Identity, their YouEye ID: youeye-api sets it from the credential YouEye ID checked, never from the agent.
 * Read only: nothing here changes the person's dashboard.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyAgentBridgeToken } from "@/lib/agents/bridge-token";
import { usableAppsForIdentity } from "@/lib/db/queries/apps";
import { findUserByIdentityId } from "@/lib/db/queries/users";
import { getUnreadCount, getUserNotifications } from "@/lib/db/queries/notifications";
import { getNotificationsOff } from "@/lib/db/queries/settings";
import { getTimelineCounts } from "@/lib/db/queries/timeline";
import { hasPIN } from "@/lib/crypto/pin-session";
import { agentTimelineRead } from "@/lib/agents/timeline-read";
import { getTimelineCollection } from "@/lib/db/queries/timeline-collection";
import { manifestCategory } from "@/lib/apps/arrangement";
import { appUrl } from "@/lib/apps/drawer-json";
import { isUuid } from "../../../../../../shared/admission";

export const dynamic = "force-dynamic";

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function answer(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function apps(identityId: string, host: string) {
  const rows = await usableAppsForIdentity(identityId);
  return answer({
    apps: rows.map((app) => {
      const url = host ? appUrl(app, { host }) : "";
      return {
        id: app.id,
        name: app.name,
        // Only an address the person's browser opens; never an app's address inside the box.
        url: url.startsWith("https://") ? url : "",
        status: (app.status === "unknown" || !app.status) && app.containerUrl ? "running" : (app.status ?? "unknown"),
        version: app.version ?? "",
        category: manifestCategory(app.manifest ?? null) ?? "",
      };
    }),
  });
}

async function notifications(identityId: string, request: NextRequest) {
  const user = await findUserByIdentityId(identityId);
  // A person who has never opened the dashboard has no notifications yet.
  if (!user) return answer({ notifications: [], unread: 0 });
  const params = request.nextUrl.searchParams;
  const limit = Math.max(1, Math.min(50, Number.parseInt(params.get("limit") ?? "20", 10) || 20));
  const off = await getNotificationsOff(user.id);
  const [rows, unread] = await Promise.all([
    getUserNotifications(user.id, { limit, offset: 0, read: params.get("unread") === "1" ? false : undefined, off }),
    getUnreadCount(user.id, off),
  ]);
  return answer({
    notifications: rows.map((row) => ({
      id: row.id,
      type: row.type,
      title: row.title,
      message: row.message ?? "",
      app: row.appId ?? "",
      read: Boolean(row.read),
      createdAt: row.createdAt ? row.createdAt.toISOString() : "",
    })),
    unread,
  });
}

async function timeline(identityId: string) {
  const user = await findUserByIdentityId(identityId);
  if (!user) return answer({ collecting: false, pinSet: false, history: 0, future: 0, imported: 0 });
  const [collection, pinSet, counts] = await Promise.all([
    getTimelineCollection(user.id), hasPIN(user.id), getTimelineCounts(user.id),
  ]);
  return answer({ collecting: Boolean(collection.enabled), pinSet, ...counts });
}

const MAX_BODY = 8 * 1024;

async function timelineRead(identityId: string, which: "entries" | "entry", request: NextRequest) {
  const text = await request.text();
  if (text.length > MAX_BODY) return answer({ error: "Too large" }, 413);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return answer({ error: "Not JSON" }, 400);
  }
  const read = await agentTimelineRead(identityId, which, body);
  return answer(read.body, read.status);
}

export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  if (!verifyAgentBridgeToken(request)) return answer({ error: "Unauthorized" }, 401);
  const identityId = request.headers.get("x-youeye-identity") ?? "";
  if (!isUuid(identityId)) return answer({ error: "X-YouEye-Identity is a YouEye ID" }, 400);
  const { path } = await context.params;
  const route = path.join("/");
  if (route !== "timeline/entries" && route !== "timeline/entry") return answer({ error: "Not found" }, 404);
  try {
    return await timelineRead(identityId, route === "timeline/entries" ? "entries" : "entry", request);
  } catch (error) {
    console.error("[agent-bridge] timeline read failed:", error instanceof Error ? error.message : error);
    return answer({ error: "The dashboard could not read it" }, 500);
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  if (!verifyAgentBridgeToken(request)) return answer({ error: "Unauthorized" }, 401);
  const identityId = request.headers.get("x-youeye-identity") ?? "";
  if (!isUuid(identityId)) return answer({ error: "X-YouEye-Identity is a YouEye ID" }, 400);
  const { path } = await context.params;
  const host = (request.headers.get("x-youeye-public-host") ?? "").toLowerCase();
  try {
    switch (path.join("/")) {
      case "apps":
        return await apps(identityId, HOST.test(host) ? host : "");
      case "notifications":
        return await notifications(identityId, request);
      case "timeline":
        return await timeline(identityId);
      default:
        return answer({ error: "Not found" }, 404);
    }
  } catch (error) {
    console.error("[agent-bridge] read failed:", error instanceof Error ? error.message : error);
    return answer({ error: "The dashboard could not read it" }, 500);
  }
}
