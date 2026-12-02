/**
 * App Drawer API
 *
 * GET /api/apps/drawer — Get user's customized app drawer
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getUserAppsWithConfig } from "@/lib/db/queries/apps";
import { hasSettingsPanel } from "@/lib/surfaces/normalize";
import { appConnect, connectPageUrl, opensConnectPage } from "@/lib/apps/connect";

function buildAppUrl(
  subdomain: string | null,
  containerUrl: string | null,
  appId: string,
  host: string,
  ssoEntryUrl: string | null
): string {
  if (!subdomain) return containerUrl ?? `/app/${appId}`;
  // Derive protocol + base domain from the request host
  const baseDomain = host.replace(/:\d+$/, "");
  const baseUrl = `https://${subdomain}.${baseDomain}`;
  return ssoEntryUrl ? `${baseUrl}${ssoEntryUrl}` : baseUrl;
}


export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const host = request.headers.get("host") ?? "";
  const data = await getUserAppsWithConfig(session.userId);

  return NextResponse.json({
    apps: data.apps.map((a) => ({
      id: a.id,
      name: a.customName ?? a.name,
      original_name: a.name,
      icon: a.icon,
      custom_icon_url: a.customIconUrl,
      // `pinned` is the new name for `visible`: whether the app shows in the
      // quick drawer. The launcher ignores it (shows all). Both sent for back-compat.
      visible: a.visible,
      pinned: a.visible,
      launcher_visible: a.launcherVisible,
      platform: a.platform,
      order: a.displayOrder,
      section_id: a.sectionId,
      folder_id: a.folderId,
      // Registered apps (have containerUrl) with "unknown" status are assumed running
      status: (a.status === "unknown" || !a.status) && a.containerUrl ? "running" : (a.status ?? "unknown"),
      version: a.version ?? null,
      subdomain: a.subdomain ?? null,
      containerUrl: a.containerUrl ?? null,
      hasSettingsPanel: hasSettingsPanel(a.manifest),
      // An app with no page for people opens its "How to connect" page here instead.
      url: opensConnectPage(a.manifest)
        ? connectPageUrl(a.id, `https://${host.replace(/:\d+$/, "")}`)
        : buildAppUrl(a.subdomain, a.containerUrl, a.id, host, a.ssoEntryUrl),
      connect: appConnect(a.manifest),
    })),
    sections: data.sections.map((s) => ({
      id: s.sectionId,
      name: s.name,
      order: s.displayOrder,
      collapsed: s.collapsed,
    })),
    folders: data.folders.map((f) => ({
      id: f.folderId,
      name: f.name,
      order: f.displayOrder,
    })),
  });
}
