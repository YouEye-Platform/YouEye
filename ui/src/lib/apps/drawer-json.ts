/**
 * The JSON of a person's apps, as `/api/v1/apps/drawer` and the Control Panel's bridge (`apps/drawer`,
 * `header/config`) send it. One mapping, so the v1 fields mean the same everywhere:
 * `pinned` / `visible` = in the person's drawer; `order` = its place in the drawer when pinned, else in All apps;
 * `launcher_order` = always its place in All apps.
 */

import type { AppWithConfig, UserApps } from "@/lib/db/queries/apps";
import { hasSettingsPanel } from "@/lib/surfaces/normalize";
import { appConnect, connectPageUrl, opensConnectPage } from "@/lib/apps/connect";
import { safeActionUrl } from "@/lib/notifications/action-url";

export interface DrawerJsonOptions {
  /** The public host the request came to (for apps on their own subdomain) */
  host: string;
  proto?: string;
}

/** A path on the app's own address: one leading slash, then nothing a browser would read as another host. */
export function isAppPath(path: string): boolean {
  return path.startsWith("/") && safeActionUrl(path) === path;
}

export function appUrl(app: Pick<AppWithConfig, "id" | "manifest" | "subdomain" | "containerUrl" | "ssoEntryUrl">, { host, proto = "https" }: DrawerJsonOptions): string {
  const baseDomain = host.replace(/:\d+$/, "");
  // An app with no page for people opens its "How to connect" page instead.
  if (opensConnectPage(app.manifest)) return connectPageUrl(app.id, `${proto}://${baseDomain}`);
  if (!app.subdomain) return app.containerUrl ?? `/app/${app.id}`;
  const baseUrl = `${proto}://${app.subdomain}.${baseDomain}`;
  // The sign-in entry comes from the app's manifest: only a path on the app's own address ("/login"), never one that
  // would change the host ("@other.example", "//other.example") or leave the web.
  return app.ssoEntryUrl && isAppPath(app.ssoEntryUrl) ? `${baseUrl}${app.ssoEntryUrl}` : baseUrl;
}

export function drawerAppJson(app: AppWithConfig, options: DrawerJsonOptions) {
  return {
    id: app.id,
    name: app.customName ?? app.name,
    original_name: app.name,
    icon: app.icon,
    icon_dark: app.iconDark,
    custom_icon_url: app.customIconUrl,
    pinned: app.pinned,
    visible: app.pinned,
    order: app.pinned && app.pinPosition !== null ? app.pinPosition : app.displayOrder,
    launcher_order: app.displayOrder,
    launcher_visible: app.launcherVisible,
    platform: app.platform,
    folder_id: app.folderId,
    new: app.isNew,
    category: app.category,
    installed_at: app.installedAt,
    bundle_id: app.bundleId,
    // Registered apps (have containerUrl) with "unknown" status are assumed running
    status: (app.status === "unknown" || !app.status) && app.containerUrl ? "running" : (app.status ?? "unknown"),
    version: app.version ?? null,
    subdomain: app.subdomain ?? null,
    containerUrl: app.containerUrl ?? null,
    hasSettingsPanel: hasSettingsPanel(app.manifest),
    url: appUrl(app, options),
    connect: appConnect(app.manifest),
  };
}

export type DrawerAppJson = ReturnType<typeof drawerAppJson>;

export function drawerJson(data: UserApps, options: DrawerJsonOptions) {
  return {
    apps: data.apps.map((app) => drawerAppJson(app, options)),
    folders: data.folders.map((folder) => ({
      id: folder.folderId,
      name: folder.name,
      order: folder.displayOrder,
      pinned: folder.pinned,
      bundle_id: folder.bundleId,
    })),
    pins: data.pins.map((pin) => ({ kind: pin.kind, id: pin.id })),
    suggestions: data.suggestions,
  };
}

export type DrawerJson = ReturnType<typeof drawerJson>;
